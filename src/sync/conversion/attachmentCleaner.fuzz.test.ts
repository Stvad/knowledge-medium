// @vitest-environment node
/**
 * Properties of the attachment cleaner, whose deletes remove what is often the
 * server's only copy of an attachment. Each case builds a Storage folder, this
 * device's byte store and a recovery bundle out of a pool of plaintexts, then
 * runs the cleaner three times: under injected faults, without faults, and
 * without faults, under the upload limit the second run asked for.
 *
 *   - Conservation: at the moment of EVERY delete request, not just at the end,
 *     what it removes is held elsewhere ({@link Books.mayDelete}). A tab can
 *     close between any two requests, so an end-state check is not enough.
 *   - Confidentiality: Storage is only ever sent a sealed object, at its own
 *     keyed name.
 *   - Soundness: a `passed` proof is true of the folder, whatever the faults,
 *     and never follows a last listing that lost an object.
 *   - Convergence: a fault-free run finishes everything a copy exists for, and
 *     passes unless the bundle itself is damaged or a limit refuses an upload.
 *
 * The oracle is the generator's record of which plaintext it put where. Names
 * are derived with `node:crypto`, and a stored object counts as a copy only when
 * it opens to the recorded bytes; no check asks the cleaner's classifier.
 *
 * What the cleaner has no way to notice is outside what a `passed` proof can
 * promise, and such a run is checked for conservation only ({@link Run.deceived}):
 * a read that returned wrong bytes, and a listing that hid objects no earlier
 * listing had shown.
 */
import { createHash, createHmac, hkdfSync } from 'node:crypto'
import fc from 'fast-check'
import { beforeAll, describe, expect, it } from 'vitest'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import { assetBytesAad } from '../crypto/aad.js'
import { BINARY_ENVELOPE_MAGIC, BINARY_ENVELOPE_OVERHEAD_BYTES } from '../crypto/binaryEnvelope.js'
import { openBytes, sealBytes } from '../crypto/byteAead.js'
import { mintCanary } from '../crypto/canary.js'
import { CONTENT_KEY_HKDF_INFO, deriveContentKeyHmac } from '../crypto/contentKey.js'
import { importWorkspaceKey } from '../crypto/workspaceKey.js'
import {
  cleanAttachments,
  limitToRaise,
  type AttachmentCleanerIO,
  type CleanerReport,
  type ConversionBundle,
  type MediaRef,
  type ObjectPath,
} from './attachmentCleaner.js'
import { createFakeAttachmentStorage, createFakeBundle, type FakeAttachmentStorage } from './test/fakeAttachmentStorage.js'

type Bytes = Uint8Array<ArrayBuffer>

const WS = 'ws-fuzz'
const WK = new Uint8Array(32).fill(7)
const K_ID = new Uint8Array(hkdfSync('sha256', WK, new Uint8Array(0), CONTENT_KEY_HKDF_INFO, 32))

let keys: {cek: CryptoKey; contentKeyHmac: CryptoKey}
let foreignCek: CryptoKey
let canary: string
beforeAll(async () => {
  const cek = await importWorkspaceKey(WK.slice())
  keys = {cek, contentKeyHmac: await deriveContentKeyHmac(WK.slice())}
  foreignCek = await importWorkspaceKey(new Uint8Array(32).fill(8))
  canary = await mintCanary(cek, WS)
})

const same = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean =>
  !!a && !!b && Buffer.compare(a, b) === 0
/** `bytes` made into other bytes. Each use has its own tag, so two damaged
 *  copies of one object never agree with each other by accident. */
const altered = (bytes: Uint8Array, tag: number): Bytes => new Uint8Array([...bytes, tag])
const DAMAGED_ENTRY = 0xa5
const DAMAGED_LOCAL = 0xb6
const MISREAD = 0xc7
const EARLIER_BYTES = 0xd8
const GARBAGE = 0xe9

// ── Generated cases ────────────────────────────────────────────────────────

/** How an object in the folder now compares with the folder the bundle archived. */
const sinceBundleArb = fc.oneof(
  {weight: 6, arbitrary: fc.constant('same' as const)},
  {weight: 1, arbitrary: fc.constantFrom('arrived' as const, 'changed' as const)},
)
type SinceBundle = 'same' | 'arrived' | 'changed'

const entryArb = fc.oneof(
  {weight: 3, arbitrary: fc.constant('intact' as const)},
  {weight: 1, arbitrary: fc.constantFrom('missing' as const, 'corrupt' as const)},
)
type Entry = 'intact' | 'missing' | 'corrupt'

const plaintextArb: fc.Arbitrary<Bytes> = fc.oneof(
  {weight: 4, arbitrary: fc.uint8Array({maxLength: 24})},
  {weight: 2, arbitrary: fc.uint8Array({minLength: 40, maxLength: 64})},
  {weight: 1, arbitrary: fc.uint8Array({maxLength: 40}).map(tail => new Uint8Array([...BINARY_ENVELOPE_MAGIC, ...tail]))},
).map(bytes => new Uint8Array(bytes))

const contentArb = fc.record({
  bytes: plaintextArb,
  /** How many blocks name it; none is an orphan upload. */
  blocks: fc.constantFrom(0, 0, 1, 1, 2),
  atRawName: fc.constantFrom('nothing', 'plaintext', 'plaintext', 'garbage'),
  atKeyedName: fc.constantFrom('nothing', 'nothing', 'sealed', 'foreign-key', 'poisoned', 'garbage', 'plaintext'),
  nested: fc.oneof({weight: 4, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
  localKeyed: fc.constantFrom('nothing', 'nothing', 'plaintext', 'damaged'),
  localRaw: fc.constantFrom('nothing', 'nothing', 'plaintext', 'damaged'),
  /** The bundle found a copy, even where none is left outside it. */
  bundled: fc.boolean(),
  sinceBundle: sinceBundleArb,
  entry: entryArb,
})

const STRAY_PATHS = ['imports/0123', 'f'.repeat(64), 'x', 'dir/note.txt'] as const
/** Names a read and a delete would address differently, or that a URL collapses. */
const UNADDRESSABLE_PATHS = ['x?y', 'dir/a b', 'a//b', 'dir/../x', './x', '..', '/x', 'x/', 'x#y', '50%', 'caf\u00e9'] as const
const strayArb = fc.record({
  path: fc.oneof(fc.constantFrom(...STRAY_PATHS), fc.constantFrom(...UNADDRESSABLE_PATHS)),
  bytes: plaintextArb,
  sinceBundle: sinceBundleArb,
  entry: entryArb,
})

/** `throw` fails before the request takes effect; `throw-after` once it has. */
const faultKindArb = fc.oneof(
  fc.record({op: fc.constant('listObjects' as const), effect: fc.constantFrom('throw' as const, 'raw-upload-first' as const, 'filtered' as const)}),
  fc.record({op: fc.constant('readObject' as const), effect: fc.constantFrom('throw' as const, 'absent' as const, 'misread' as const)}),
  fc.record({op: fc.constant('uploadLimit' as const), effect: fc.constant('throw' as const)}),
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('writeObject' as const),
      effect: fc.constantFrom('throw' as const, 'throw-after' as const, 'throw-after' as const, 'lost' as const, 'lost' as const, 'refused' as const),
    }),
  },
  fc.record({op: fc.constant('deleteObject' as const), effect: fc.constantFrom('throw' as const, 'throw-after' as const, 'ignored' as const)}),
  fc.record({
    op: fc.constantFrom('readLocal' as const, 'writeLocal' as const, 'readArchivedObject' as const, 'readAttachment' as const),
    effect: fc.constant('throw' as const),
  }),
)
const faultArb = fc.record({
  kind: faultKindArb,
  /** The first call to the operation it hits, and how many after that. */
  from: fc.nat({max: 4}),
  times: fc.constantFrom(1, 1, 2, Infinity),
  /** The user stops the run during that call. */
  stop: fc.oneof({weight: 7, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
})
/** A session that lapses mid-run: every later listing comes back empty. */
const lapseArb = fc.integer({min: 1, max: 2}).map(from =>
  [{kind: {op: 'listObjects' as const, effect: 'filtered' as const}, from, times: Infinity, stop: false}])
type Fault = typeof faultArb extends fc.Arbitrary<infer T> ? T : never

const caseArb = fc.record({
  contents: fc.uniqueArray(contentArb, {
    minLength: 1,
    maxLength: 4,
    selector: content => Buffer.from(content.bytes).toString('hex'),
  }),
  strays: fc.uniqueArray(strayArb, {maxLength: 3, selector: stray => stray.path}),
  /** Hashes that name no object; the last is a real object's, miscased. */
  malformedMedia: fc.uniqueArray(fc.constantFrom('sha256:zz', 'md5:0', 'uppercase'), {maxLength: 2}),
  withBundle: fc.oneof({weight: 3, arbitrary: fc.constant(true)}, {weight: 1, arbitrary: fc.constant(false)}),
  limit: fc.constantFrom(1000, 80),
  limitReadable: fc.boolean(),
  mediaFromServer: fc.boolean(),
  faults: fc.oneof(
    {weight: 6, arbitrary: fc.array(faultArb, {maxLength: 4})},
    {weight: 1, arbitrary: lapseArb},
  ),
})
type Case = typeof caseArb extends fc.Arbitrary<infer T> ? T : never

// ── The generator's own record of a case ───────────────────────────────────

interface Content {
  readonly bytes: Bytes
  readonly hash: string
  readonly raw: ObjectPath
  readonly keyed: ObjectPath
  readonly blockIds: readonly string[]
}

const contentOf = (bytes: Bytes, blockIds: readonly string[]): Content => {
  const digest = createHash('sha256').update(bytes).digest()
  return {
    bytes,
    blockIds,
    hash: `sha256:${digest.toString('hex')}`,
    raw: digest.toString('hex'),
    keyed: createHmac('sha256', K_ID).update(digest).digest('hex'),
  }
}

const sealFor = (content: Content, plaintext = content.bytes, cek = keys.cek): Promise<Bytes> =>
  sealBytes(cek, plaintext, assetBytesAad(content.hash, WS))

const opensTo = async (content: Content, stored: Bytes | undefined): Promise<boolean> => {
  if (!stored) return false
  try {
    return same(await openBytes(keys.cek, stored, assetBytesAad(content.hash, WS)), content.bytes)
  } catch {
    return false
  }
}

interface BundleBooks {
  readonly archived: ReadonlyMap<ObjectPath, Bytes>
  readonly attachments: ReadonlyMap<string, Bytes>
  readonly noVerifiedSource: ReadonlySet<string>
  /** Every path archived, an entry since lost included. */
  readonly archivedPaths: ReadonlySet<ObjectPath>
  /** Nothing in it is damaged and no archived object has changed since. */
  readonly undamaged: boolean
}

/** What the case put where, and what follows from it for the cleaner. */
class Books {
  constructor(
    readonly store: FakeAttachmentStorage,
    readonly contents: readonly Content[],
    readonly bundle: BundleBooks | null,
  ) {}

  archiveHolds(path: ObjectPath, bytes: Bytes): boolean {
    return same(this.bundle?.archived.get(path), bytes)
  }

  isRaw(content: Content): boolean {
    return same(this.store.objects.get(content.raw), content.bytes)
  }

  isKeyed(content: Content): Promise<boolean> {
    return opensTo(content, this.store.objects.get(content.keyed))
  }

  /** A copy outside Storage: on this device, or in the bundle. */
  heldOutside({bytes, hash, raw, keyed}: Content): boolean {
    const {local} = this.store
    return same(local.get(raw), bytes) || same(local.get(keyed), bytes) || same(this.bundle?.attachments.get(hash), bytes)
  }

  /** The bundle should hold it and doesn't. */
  bundleLost({hash, bytes}: Content): boolean {
    const {bundle} = this
    return bundle !== null && !bundle.noVerifiedSource.has(hash) && !same(bundle.attachments.get(hash), bytes)
  }

  /**
   * KNOWN ISSUE (fuzz): is a sealed copy here that no later run can recognize,
   * at a name the bundle archived other bytes for? Its raw object, which no
   * block names, was uploaded after the bundle was taken, so nothing records
   * its hash once it is converted, and the proof waits for good. Nothing is lost,
   * and the upload itself breaks the single-client contract.
   */
  async holdsUnknownOrphan(): Promise<boolean> {
    const {store, bundle} = this
    for (const content of this.contents) {
      const {blockIds, raw, keyed} = content
      if (blockIds.length > 0 || !bundle?.archivedPaths.has(keyed) || bundle.archivedPaths.has(raw)) continue
      if ((await this.isKeyed(content)) && !this.archiveHolds(keyed, store.objects.get(keyed)!)) return true
    }
    return false
  }

  /**
   * May the object at `path` go now? A raw object, only once its sealed copy is
   * in place. Whatever sits at a plaintext's keyed name, once that plaintext is
   * held elsewhere. Anything, but a raw object, that the bundle holds byte for byte.
   */
  async mayDelete(path: ObjectPath): Promise<boolean> {
    const bytes = this.store.objects.get(path)
    if (!bytes) return true
    const raw = this.contents.find(content => content.raw === path)
    if (raw && same(bytes, raw.bytes)) return this.isKeyed(raw)
    if (this.archiveHolds(path, bytes)) return true
    const keyed = this.contents.find(content => content.keyed === path)
    return keyed !== undefined && (this.isRaw(keyed) || this.heldOutside(keyed))
  }
}

const buildCase = async (input: Case): Promise<{books: Books; media: MediaRef[]}> => {
  const store = createFakeAttachmentStorage({limit: input.limit})
  store.reportedLimit = input.limitReadable ? input.limit : null
  const archived = new Map<ObjectPath, Bytes>()
  const archivedPaths = new Set<ObjectPath>()
  const attachments = new Map<string, Bytes>()
  const noVerifiedSource = new Set<string>()
  let undamaged = true
  const mediaRawNames = new Set<ObjectPath>()

  const place = (path: ObjectPath, bytes: Bytes, sinceBundle: SinceBundle, entry: Entry, addressable = true) => {
    store.objects.set(path, bytes)
    // What the bundle archives: every object it can address, but for media blocks' raw names.
    if (sinceBundle === 'arrived' || mediaRawNames.has(path) || !addressable) return
    archivedPaths.add(path)
    if (sinceBundle === 'changed' || entry !== 'intact') undamaged = false
    if (entry === 'missing') return
    const then = sinceBundle === 'changed' ? altered(bytes, EARLIER_BYTES) : bytes
    archived.set(path, entry === 'corrupt' ? altered(then, DAMAGED_ENTRY) : then)
  }

  const contents: Content[] = []
  for (const [i, spec] of input.contents.entries()) {
    const content = contentOf(spec.bytes, Array.from({length: spec.blocks}, (_, n) => `block-${i}-${n}`))
    contents.push(content)
    const {bytes, hash, raw, keyed, blockIds} = content
    const {sinceBundle, entry} = spec
    if (blockIds.length > 0) mediaRawNames.add(raw)
    if (spec.atRawName !== 'nothing') place(raw, spec.atRawName === 'plaintext' ? bytes : altered(bytes, GARBAGE), sinceBundle, entry)
    if (spec.nested) place(`dir/${raw}`, bytes, sinceBundle, entry)
    if (spec.atKeyedName !== 'nothing') {
      const occupant = {
        'sealed': () => sealFor(content),
        'foreign-key': () => sealFor(content, bytes, foreignCek),
        'poisoned': () => sealFor(content, altered(bytes, GARBAGE)),
        'garbage': async () => altered(bytes, GARBAGE),
        'plaintext': async () => bytes,
      }[spec.atKeyedName]
      place(keyed, await occupant(), sinceBundle, entry)
    }
    if (spec.localKeyed !== 'nothing') store.local.set(keyed, spec.localKeyed === 'plaintext' ? bytes : altered(bytes, DAMAGED_LOCAL))
    if (spec.localRaw !== 'nothing') store.local.set(raw, spec.localRaw === 'plaintext' ? bytes : altered(bytes, DAMAGED_LOCAL))
    if (blockIds.length === 0) continue
    const hadSource = spec.bundled || spec.localRaw === 'plaintext' || (spec.atRawName === 'plaintext' && sinceBundle === 'same')
    if (!hadSource) noVerifiedSource.add(hash)
    else {
      if (entry !== 'intact') undamaged = false
      if (entry !== 'missing') attachments.set(hash, entry === 'corrupt' ? altered(bytes, DAMAGED_ENTRY) : bytes)
    }
  }
  for (const {path, bytes, sinceBundle, entry} of input.strays) {
    place(path, bytes, sinceBundle, entry, !(UNADDRESSABLE_PATHS as readonly string[]).includes(path))
  }

  const media = contents.flatMap(({hash, blockIds}) => blockIds.map(blockId => ({blockId, contentHash: hash})))
  for (const [i, kind] of input.malformedMedia.entries()) {
    const contentHash = kind === 'uppercase' ? `sha256:${contents[0].raw.toUpperCase()}` : kind
    media.push({blockId: `malformed-${i}`, contentHash})
    noVerifiedSource.add(contentHash)
  }
  const bundle = input.withBundle ? {archived, attachments, noVerifiedSource, archivedPaths, undamaged} : null
  return {books: new Books(store, contents, bundle), media}
}

// ── Running the cleaner ────────────────────────────────────────────────────

const reached = {
  'a run a listing failure ended': 0,
  'a run the user stopped': 0,
  'a pass despite a fault': 0,
  'a raw object converted': 0,
  'a raw object refused for its size': 0,
  'an occupant of a keyed name replaced': 0,
  'an archived object deleted': 0,
  'a keyed copy rebuilt': 0,
  'an only copy kept on this device to convert it': 0,
  'media with no copy anywhere, in a passed proof': 0,
  'an object left and reported by a passed proof': 0,
  'a misread object': 0,
  'a listing that lost what an earlier one showed': 0,
  'a raw upload during the run': 0,
  'an unaddressable object': 0,
  'a write that took effect but failed': 0,
  'a delete that took effect but failed': 0,
  'a damaged bundle holding the proof back': 0,
  'a limit raised to what the report asked for': 0,
}

interface Run {
  /** Null when the run ended without one. */
  readonly report: CleanerReport | null
  readonly violations: readonly string[]
  /** Uploads that landed. */
  readonly writes: number
  /** A read returned bytes the object does not hold, or a listing hid an object
   *  the run had not seen. */
  readonly deceived: boolean
  /** Its last listing lacked something the run had reason to believe was there. */
  readonly lost: boolean
  /** A listing came back empty of what the folder holds. */
  readonly filtered: boolean
  readonly faulted: boolean
}

const runCleaner = async (books: Books, media: readonly MediaRef[], input: Case, faults: readonly Fault[]): Promise<Run> => {
  const {store, contents, bundle} = books
  const violations: string[] = []
  const stop = new AbortController()
  const calls = new Map<string, number>()
  let writes = 0
  let misread = false
  let hidden = false
  let filtered = false
  let lost = false
  /** What the run has reason to believe the folder holds. */
  const shown = new Set<ObjectPath>()
  let faulted = false

  /** The effect of the fault this call hits, if any. */
  const hit = (op: Fault['kind']['op']): Fault['kind']['effect'] | null => {
    const n = calls.get(op) ?? 0
    calls.set(op, n + 1)
    const fault = faults.find(f => f.kind.op === op && n >= f.from && n < f.from + f.times)
    if (!fault) return null
    faulted = true
    if (fault.stop) stop.abort(new DOMException('stopped', 'AbortError'))
    return fault.kind.effect
  }
  const failing = <A extends unknown[], R>(op: Fault['kind']['op'], call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (hit(op) === 'throw') throw new Error(`${op} failed`)
      return call(...args)
    }
  const addressed = (op: string, path: ObjectPath) => {
    if ((UNADDRESSABLE_PATHS as readonly string[]).includes(path)) violations.push(`${op} of the unaddressable ${path}`)
  }

  const io: AttachmentCleanerIO = {
    async listObjects(signal) {
      const effect = hit('listObjects')
      if (effect === 'throw') throw new Error('listObjects failed')
      if (effect === 'raw-upload-first') {
        // Another client's upload: never over an object already there.
        const late = contents.find(content => !store.objects.has(content.raw))
        if (late) {
          reached['a raw upload during the run']++
          store.objects.set(late.raw, late.bytes)
        }
      }
      const stored = await store.io.listObjects(signal)
      const listing = effect === 'filtered' ? [] : stored
      if (effect === 'filtered') {
        filtered = true
        hidden ||= stored.some(path => !shown.has(path))
      }
      lost = [...shown].some(path => !listing.includes(path))
      if (lost) reached['a listing that lost what an earlier one showed']++
      for (const path of listing) shown.add(path)
      return listing
    },
    async readObject(path) {
      addressed('a read', path)
      const effect = hit('readObject')
      if (effect === 'throw') throw new Error('readObject failed')
      if (effect === 'absent') return null
      const bytes = await store.io.readObject(path)
      if (effect !== 'misread' || !bytes) return bytes
      misread = true
      return altered(bytes, MISREAD)
    },
    uploadLimit: failing('uploadLimit', store.io.uploadLimit),
    async writeObject(path, bytes) {
      const content = contents.find(({keyed}) => keyed === path)
      if (!content || !(await opensTo(content, bytes))) violations.push(`a write to ${path} that is not its sealed object`)
      const effect = hit('writeObject')
      if (effect === 'throw') throw new Error('writeObject failed')
      if (effect === 'refused') return {kind: 'refused', status: 400}
      if (effect === 'lost') return {kind: 'written'}
      const result = await store.io.writeObject(path, bytes)
      if (result.kind === 'written') writes++
      if (effect === 'throw-after') {
        if (result.kind === 'written') reached['a write that took effect but failed']++
        throw new Error('writeObject failed late')
      }
      if (result.kind === 'written') shown.add(path)
      return result
    },
    async deleteObject(path, signal) {
      addressed('a delete', path)
      if (!(await books.mayDelete(path))) violations.push(`a delete of ${path}, whose bytes nothing else holds`)
      const effect = hit('deleteObject')
      if (effect === 'throw') throw new Error('deleteObject failed')
      if (effect !== 'throw-after') shown.delete(path) // confirmed, so the run takes it for gone
      if (effect === 'ignored') return
      if (contents.some(({keyed}) => keyed === path)) reached['an occupant of a keyed name replaced']++
      await store.io.deleteObject(path, signal)
      if (effect === 'throw-after') {
        reached['a delete that took effect but failed']++
        throw new Error('deleteObject failed late')
      }
    },
    mediaBlocks: async () => media,
    readLocal: failing('readLocal', store.io.readLocal),
    writeLocal: failing('writeLocal', async (name, bytes) => {
      const content = contents.find(({keyed}) => keyed === name)
      if (!content || !same(bytes, content.bytes)) violations.push(`a local copy under ${name} that is not its plaintext`)
      reached['an only copy kept on this device to convert it']++
      await store.io.writeLocal(name, bytes)
    }),
  }
  const reader = bundle && createFakeBundle(bundle.archived, bundle.attachments, bundle.noVerifiedSource)
  const conversionBundle: ConversionBundle | null = bundle && reader && {
    archivedPaths: bundle.archivedPaths,
    noVerifiedSource: bundle.noVerifiedSource,
    readArchivedObject: failing('readArchivedObject', reader.readArchivedObject),
    readAttachment: failing('readAttachment', reader.readAttachment),
  }

  let report: CleanerReport | null = null
  try {
    report = await cleanAttachments({
      workspaceId: WS,
      io,
      keys,
      canary,
      bundle: conversionBundle,
      ...(input.mediaFromServer ? {media} : {}),
      signal: stop.signal,
    })
  } catch (error) {
    // Only a stop or a failed listing ends a run; every other fault is reported.
    const message = error instanceof Error ? error.message : String(error)
    if (message === 'stopped') reached['a run the user stopped']++
    else if (message === 'listObjects failed') reached['a run a listing failure ended']++
    else throw error
  }
  if (misread) reached['a misread object']++
  return {report, violations, writes, deceived: misread || hidden, lost, filtered, faulted}
}

// ── Checks ─────────────────────────────────────────────────────────────────

/** Every object the folder started with is still there, or held by what
 *  {@link Books.mayDelete} accepts in its place; every local copy is still good. */
const expectConserved = async (
  books: Books,
  before: ReadonlyMap<ObjectPath, Bytes>,
  localBefore: ReadonlyMap<string, Bytes>,
) => {
  const {store, contents} = books
  for (const [path, bytes] of before) {
    if (same(store.objects.get(path), bytes) || books.archiveHolds(path, bytes)) continue
    const content = contents.find(({raw, keyed}) => raw === path || keyed === path)
    const held = content !== undefined && ((await books.isKeyed(content)) || books.isRaw(content) || books.heldOutside(content))
    expect(held, `the object at ${path} is gone, and nothing else holds it`).toBe(true)
  }
  for (const {bytes, raw, keyed} of contents) {
    for (const name of [raw, keyed]) {
      if (same(localBefore.get(name), bytes)) expect(store.local.get(name)).toEqual(bytes)
    }
  }
}

/** What a report says happened is so. It speaks for the final listing, so only
 *  of a run whose listings were whole. */
const expectHappened = async (books: Books, report: CleanerReport) => {
  const {store, contents} = books
  for (const path of report.converted) {
    const content = contents.find(({raw}) => raw === path)!
    expect(store.objects.has(path), `${path} is reported converted`).toBe(false)
    expect(await books.isKeyed(content), `${path} is reported converted`).toBe(true)
  }
  for (const path of report.deleted) {
    // Its name may hold a sealed copy placed there since.
    const now = store.objects.get(path)
    expect(now !== undefined && books.archiveHolds(path, now), `${path} is reported deleted`).toBe(false)
  }
  for (const hash of report.rebuilt) {
    expect(await books.isKeyed(contents.find(content => content.hash === hash)!), `${hash} is reported rebuilt`).toBe(true)
  }
}

/** What a report says of the folder now is so, and a passed proof is true. */
const expectTrue = async (books: Books, media: readonly MediaRef[], report: CleanerReport) => {
  const {store, contents} = books
  for (const {path, reason} of report.left) {
    const archived = books.bundle?.archivedPaths.has(path) ?? false
    expect(reason === 'archive-mismatch' || reason === 'bundle-unreadable', `${path} left as ${reason}`).toBe(archived)
  }
  if (report.proof.kind !== 'passed') return

  const leftPaths = new Set(report.left.map(({path}) => path))
  for (const path of store.objects.keys()) {
    const content = contents.find(({keyed}) => keyed === path)
    if (content && (await books.isKeyed(content))) continue
    expect(leftPaths, 'a passed proof is silent about an object that is not sealed').toContain(path)
    expect(books.bundle?.archivedPaths.has(path) ?? false, 'an archived object under a passed proof').toBe(false)
  }
  const unrecoverable = new Map(report.proof.unrecoverable.map(({contentHash, blockIds}) => [contentHash, blockIds]))
  for (const content of contents) {
    expect(books.isRaw(content), 'a raw object under a passed proof').toBe(false)
    if (content.blockIds.length === 0) continue
    if (await books.isKeyed(content)) {
      expect(unrecoverable.has(content.hash)).toBe(false)
      continue
    }
    expect(unrecoverable.get(content.hash), 'media neither sealed nor reported').toEqual(content.blockIds)
    expect(books.heldOutside(content), 'media reported unrecoverable, with a copy in hand').toBe(false)
    expect(same(store.objects.get(content.keyed), content.bytes), 'media reported unrecoverable, still in Storage').toBe(false)
  }
  const known = new Set(contents.map(({hash}) => hash))
  for (const {contentHash, blockId} of media) {
    if (!known.has(contentHash)) expect(unrecoverable.get(contentHash), 'a malformed hash').toContain(blockId)
  }
}

/** One fault-free run: every content a copy exists for ends up sealed. */
const cleanRun = async (books: Books, media: readonly MediaRef[], input: Case, limit: number): Promise<{run: Run; report: CleanerReport}> => {
  const {store, contents} = books
  const expected: {content: Content; outcome: 'sealed' | 'refused' | 'waits' | 'no-copy' | 'untouched'}[] = []
  for (const content of contents) {
    const isMedia = content.blockIds.length > 0
    const plaintextAtKeyedName = same(store.objects.get(content.keyed), content.bytes)
    const source =
      books.isRaw(content) ||
      (isMedia && (books.heldOutside(content) || (plaintextAtKeyedName && !books.bundleLost(content))))
    const fits = content.bytes.length + BINARY_ENVELOPE_OVERHEAD_BYTES <= limit
    const sealed = isMedia && (await books.isKeyed(content)) && !books.isRaw(content)
    const outcome = sealed ? 'sealed'
      : source ? (fits ? 'sealed' : 'refused')
      : !isMedia ? 'untouched'
      : books.bundleLost(content) ? 'waits' : 'no-copy'
    expected.push({content, outcome})
  }
  const before = new Map(store.objects)
  const localBefore = new Map(store.local)
  const run = await runCleaner(books, media, input, [])
  expect(run.violations).toEqual([])
  await expectConserved(books, before, localBefore)
  const report = run.report!
  await expectHappened(books, report)
  await expectTrue(books, media, report)

  expect(report.errors).toEqual([])
  const unverified = new Set(report.proof.kind === 'passed' ? [] : report.proof.unverified)
  for (const {content, outcome} of expected) {
    if (outcome === 'sealed') {
      expect(await books.isKeyed(content), 'content with a copy, sealed by a fault-free run').toBe(true)
      expect(books.isRaw(content)).toBe(false)
      expect(unverified.has(content.hash)).toBe(false)
    }
    if (outcome === 'refused') {
      expect(report.refused.map(({sealedBytes}) => sealedBytes)).toContain(content.bytes.length + BINARY_ENVELOPE_OVERHEAD_BYTES)
      expect(report.proof.kind).toBe('not-passed')
      if (content.blockIds.length > 0) {
        expect(unverified.has(content.hash), 'media waits for its refused upload unless a sealed copy was there').toBe(!(await books.isKeyed(content)))
      }
    }
    if (outcome === 'waits') expect(unverified, 'media the bundle should hold').toContain(content.hash)
    if (outcome === 'no-copy') expect(unverified.has(content.hash)).toBe(false)
  }
  return {run, report}
}

const tally = (run: Run) => {
  const {report} = run
  if (!report) return
  if (report.converted.length > 0) reached['a raw object converted']++
  if (report.refused.some(({status}) => status === 413)) reached['a raw object refused for its size']++
  if (report.deleted.length > 0) reached['an archived object deleted']++
  if (report.rebuilt.length > 0) reached['a keyed copy rebuilt']++
  if (report.left.some(({reason}) => reason === 'unaddressable')) reached['an unaddressable object']++
  if (report.proof.kind !== 'passed') return
  if (run.faulted) reached['a pass despite a fault']++
  if (report.proof.unrecoverable.some(({blockIds}) => blockIds.some(id => id.startsWith('block-')))) {
    reached['media with no copy anywhere, in a passed proof']++
  }
  if (report.left.length > 0) reached['an object left and reported by a passed proof']++
}

describe('cleanAttachments (property)', () => {
  it('loses no bytes under faults, proves only what is true, and converges once they stop', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async input => {
        const {books, media} = await buildCase(input)
        const before = new Map(books.store.objects)
        const localBefore = new Map(books.store.local)

        const faulty = await runCleaner(books, media, input, input.faults)
        expect(faulty.violations).toEqual([])
        await expectConserved(books, before, localBefore)
        if (faulty.lost && faulty.report) expect(faulty.report.proof.kind, 'the last listing lost an object').toBe('not-passed')
        if (!faulty.faulted) expect(faulty.report!.errors).toEqual([])
        if (faulty.report && !faulty.deceived) {
          if (!faulty.filtered) await expectHappened(books, faulty.report)
          await expectTrue(books, media, faulty.report)
          tally(faulty)
        }

        const second = await cleanRun(books, media, input, input.limit)
        tally(second.run)

        const raiseTo = limitToRaise(second.report.refused)
        const limit = raiseTo ?? input.limit
        const raised = createFakeAttachmentStorage({limit})
        raised.reportedLimit = input.limitReadable ? limit : null
        for (const [path, bytes] of books.store.objects) raised.objects.set(path, bytes)
        for (const [name, bytes] of books.store.local) raised.local.set(name, bytes)
        const raisedBooks = new Books(raised, books.contents, books.bundle)
        const waitsForGood = await raisedBooks.holdsUnknownOrphan()
        const third = await cleanRun(raisedBooks, media, input, limit)
        expect(third.report.refused).toEqual([])
        if (raiseTo !== null) reached['a limit raised to what the report asked for']++
        if ((books.bundle === null || books.bundle.undamaged) && !waitsForGood) expect(third.report.proof).toMatchObject({kind: 'passed'})
        else if (third.report.proof.kind !== 'passed') reached['a damaged bundle holding the proof back']++
        if (second.report.proof.kind === 'passed') {
          expect(third.run.writes, 'a run over a folder just proved clean').toBe(0)
          if (!waitsForGood) expect(third.report.proof).toEqual(second.report.proof)
        }
      }),
      fuzzParams(300),
    )
    // Non-vacuity, over the fixed smoke sample only: a replay or a short random
    // run may miss a shape by chance.
    const {FUZZ_RUNS, FUZZ_TIME_MS, FUZZ_SEED, FUZZ_PATH} = process.env
    if (FUZZ_RUNS || FUZZ_TIME_MS || FUZZ_SEED || FUZZ_PATH) return
    for (const [shape, count] of Object.entries(reached)) expect(count, `never reached: ${shape}`).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

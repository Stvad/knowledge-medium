// @vitest-environment node
/**
 * Properties of a bundle's `.jsonl` parts, which key-loss recovery and the check
 * before the purge both read back: whatever chunks a drive hands the bytes over
 * in, `scanPart` returns the rows that were written, and never a damaged part's.
 *
 * A real `Blob` picks its own chunk sizes, far larger than any test row, so the
 * generator cuts the stream itself: inside UTF-8 sequences, beside newlines, and
 * into empty chunks. Expected rows come from the generator, digests from
 * `node:crypto`, and the text of a cut-off part from `Buffer`.
 */
import { createHash } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import { codePointUnitArb, utf16UnitArb } from '@/test/arbitraries/utf16'
import { MemoryBundleFolder } from '../test/memoryBundleFolder.js'
import { scanPart, writeJsonlPart } from './bundleParts.js'

const PART = 'part.jsonl'
const NEWLINE = 0x0a

/** Text that stresses the line splitter: what JSON must escape, what other
 *  line splitters break on, what a decoder may strip, and every UTF-8 length. */
const unitArb = fc.oneof(
  fc.constantFrom('\n', '\r', '\u2028', '\u2029', '\u0085', '\0', '\ufeff', '"', '\\', 'a', '\u00e9', '\u20ac', '\u{1f600}'),
  codePointUnitArb,
  utf16UnitArb,
)
const textArb = fc.string({unit: unitArb, maxLength: 12})
const rowArb = fc.oneof(
  fc.record({id: textArb, content: textArb, event_id: fc.integer(), deleted: fc.boolean(), source: fc.option(textArb)}),
  textArb,
  fc.array(textArb, {maxLength: 3}),
)
const rowsArb = fc.array(rowArb, {maxLength: 6})

/** Where the stream is cut: any offsets, or after every byte. */
const cutsArb = fc.oneof(
  {weight: 4, arbitrary: fc.array(fc.nat({max: 1 << 20}), {maxLength: 12})},
  {weight: 1, arbitrary: fc.constant('every-byte' as const)},
)
type Cuts = typeof cutsArb extends fc.Arbitrary<infer T> ? T : never

const reached = {'a cut inside a UTF-8 sequence': 0, 'a cut before a newline': 0, 'a cut after a newline': 0, 'an empty chunk': 0}
const isContinuation = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80

/** `bytes` as a drive would hand them over: only `stream()` is read. */
const blobOf = (bytes: Uint8Array<ArrayBuffer>, cuts: Cuts): Blob => {
  const offsets = cuts === 'every-byte'
    ? Array.from(bytes, (_, i) => i)
    : cuts.map(cut => cut % (bytes.length + 1)).sort((a, b) => a - b)
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let start = 0
  for (const end of [...offsets, bytes.length]) {
    chunks.push(bytes.slice(start, end))
    if (start === end) reached['an empty chunk']++
    if (isContinuation(bytes[end])) reached['a cut inside a UTF-8 sequence']++
    if (bytes[end] === NEWLINE) reached['a cut before a newline']++
    if (end > 0 && end < bytes.length && bytes[end - 1] === NEWLINE) reached['a cut after a newline']++
    start = end
  }
  const stream = () => new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return {stream} as unknown as Blob
}

const digestOf = (bytes: Uint8Array) => ({sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length})

const writePartOf = async (rows: readonly unknown[]) => {
  const folder = new MemoryBundleFolder()
  const written = await writeJsonlPart(folder, PART, async writeRow => {
    for (const row of rows) await writeRow(row)
  })
  return {written, bytes: folder.files.get(PART)!}
}

const scanLines = async (bytes: Uint8Array<ArrayBuffer>, cuts: Cuts) => {
  const lines: string[] = []
  const digest = await scanPart(blobOf(bytes, cuts), line => lines.push(line))
  return {lines, digest}
}

describe('.jsonl parts (property)', () => {
  it('read back as the rows written, with the digest of the file, however the bytes are chunked', async () => {
    await fc.assert(
      fc.asyncProperty(rowsArb, cutsArb, async (rows, cuts) => {
        const {written, bytes} = await writePartOf(rows)
        expect(written).toEqual({...digestOf(bytes), lines: rows.length})

        const {lines, digest} = await scanLines(bytes, cuts)
        expect(lines.map(line => JSON.parse(line) as unknown)).toEqual(rows)
        expect(digest).toEqual(digestOf(bytes))
        expect(await scanPart(blobOf(bytes, cuts))).toEqual(digestOf(bytes))
      }),
      fuzzParams(300),
    )
    // Non-vacuity, over the fixed smoke sample only: a replay or a short random
    // run may miss a shape by chance.
    const {FUZZ_RUNS, FUZZ_TIME_MS, FUZZ_SEED, FUZZ_PATH} = process.env
    if (FUZZ_RUNS || FUZZ_TIME_MS || FUZZ_SEED || FUZZ_PATH) return
    for (const [shape, count] of Object.entries(reached)) expect(count, `never reached: ${shape}`).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('a part of several write chunks holds every row in order', async () => {
    // Around the writer's 1 MiB buffer: rows that fill it, overflow it, or just miss.
    const lengthArb = fc.oneof(fc.nat({max: 40}), fc.integer({min: (1 << 20) - 20, max: (1 << 20) + 20}), fc.constant(1 << 19))
    await fc.assert(
      fc.asyncProperty(fc.array(lengthArb, {minLength: 1, maxLength: 5}), fc.array(fc.nat({max: 1 << 23}), {maxLength: 4}), async (lengths, cuts) => {
        const rows = lengths.map((length, i) => String(i).repeat(length))
        const {written, bytes} = await writePartOf(rows)
        expect(written).toEqual({...digestOf(bytes), lines: rows.length})
        const {lines, digest} = await scanLines(bytes, cuts)
        // Not `toEqual`: a failure would print megabytes.
        expect(lines.length).toBe(rows.length)
        expect(lines.every((line, i) => JSON.parse(line) === rows[i])).toBe(true)
        expect(digest).toEqual(digestOf(bytes))
      }),
      fuzzParams(10),
    )
  }, fuzzTestTimeout())

  it('a part cut short is refused, or read to its last byte, under its own digest', async () => {
    await fc.assert(
      fc.asyncProperty(rowsArb, fc.nat({max: 1 << 20}), cutsArb, async (rows, at, cuts) => {
        const {bytes} = await writePartOf(rows)
        const length = at % (bytes.length + 1)
        const short = bytes.slice(0, length)
        const scan = scanLines(short, cuts)
        if (isContinuation(bytes[length])) {
          await expect(scan).rejects.toThrow()
          return
        }
        const {lines, digest} = await scan
        const expected = Buffer.from(short).toString('utf8').split('\n')
        if (expected.at(-1) === '') expected.pop()
        expect(lines).toEqual(expected)
        expect(digest).toEqual(digestOf(short))
      }),
      fuzzParams(300),
    )
  }, fuzzTestTimeout())

  it('a byte that is not UTF-8 is refused wherever it is, never read as a replacement character', async () => {
    await fc.assert(
      fc.asyncProperty(rowsArb, fc.nat({max: 1 << 20}), fc.constantFrom(0xff, 0xc0, 0xf8), cutsArb, async (rows, at, bad, cuts) => {
        const {bytes} = await writePartOf([...rows, 'last'])
        const damaged = bytes.slice()
        damaged[at % bytes.length] = bad
        await expect(scanLines(damaged, cuts)).rejects.toThrow()
        // Without lines to hand on, it is only hashed: the digest is what catches it.
        expect(await scanPart(blobOf(damaged, cuts))).toEqual(digestOf(damaged))
      }),
      fuzzParams(150),
    )
  }, fuzzTestTimeout())
})

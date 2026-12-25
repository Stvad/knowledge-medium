// @vitest-environment node
/**
 * Fuzz suite for undo back through a whole session, and redo forward again,
 * with the references and alias pipelines running. Those write in transactions
 * of their own after an edit, making a page for each new `[[name]]` and removing
 * it once nothing needs it, and no undo entry holds what they wrote.
 *
 * The suite records what every block a person made shows after each edit
 * ({@link State}, read with SQL), so what an undo or a redo must bring back is
 * the state recorded on that side of the edit:
 *  - every press acts, and none is refused;
 *  - pressed one at a time, each lands on its recorded state, and the full
 *    consistency audit finds no stale link after it;
 *  - pressed one right behind the other, the last undo lands on the first state
 *    and the last redo on the final one.
 * A page the pipeline made and nobody edited comes and goes with the links, so
 * of those only the ones in use are compared, by name, once everything has been
 * redone.
 *
 * KNOWN ISSUE (fuzz): such a page, moved under a block that is then deleted, is
 * not made again as it was: a later `[[name]]` keeps no link, undo or not. The
 * suite does not move those pages.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { ChangeScope, type BlockData } from '@/data/api'
import { parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { definitionSeedsFacet } from '@/data/facets.js'
import { deleteBlock } from '@/data/mutators'
import { aliasesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { isAliasSeatSlotId } from '@/data/targets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { assertLegalKernelRejection, pick } from '@/data/test/fuzzKernelHarness'
import { PLAINTEXT_ALIAS_SEATS } from '@/data/test/plaintextAliasSeats'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { runConsistencyAudit } from '@/plugins/data-integrity/audit'
import { referencesDataExtension } from '../dataExtension.ts'
import { refTestSeed } from './refTestSeeds.ts'

const WS = 'ws-1'
/** Ids the suite's `newId` mints, for the blocks a person makes; the pages the
 *  pipeline makes are at derived ids. */
const MINTED = '00000000-0000-4000-8000-'
const mintedId = (n: number): string => `${MINTED}${String(n).padStart(12, '0')}`
const ROOT = mintedId(0)
const NAMES = ['Foo', 'Bar', 'Baz Qux'] as const
const SCOPE = ChangeScope.BlockDefault
/** Past the delay of the cleanup that follows a page's creation. */
const CLEANUP_MS = 4001
const reviewer = refTestSeed('reviewer', 'ref')

// ──── edits ────

type Fragment = {k: 'text'; s: string} | {k: 'name'; at: number} | {k: 'ref'; to: number; form: number}
type Edit =
  | {op: 'create'; parent: number; text: Fragment[]}
  | {op: 'page'; parent: number; name: number}
  | {op: 'content'; id: number; text: Fragment[]}
  | {op: 'alias' | 'retitle'; id: number; name: number}
  | {op: 'delete'; ids: number[]}
  /** A note on a page the pipeline made. */
  | {op: 'note'; page: number}
  /** Delete everything on such a page and every block that links to it. */
  | {op: 'empty'; page: number}
  | {op: 'renamePage'; page: number; name: number}
  | {op: 'mergeIntoPage'; page: number; from: number}
  | {op: 'deletePage'; page: number}
  | {op: 'merge'; into: number; from: number}
  | {op: 'move'; id: number; parent: number}
  | {op: 'indent' | 'outdent'; id: number}
  | {op: 'reviewer'; id: number; target: number}
  | {op: 'split'; id: number; at: number}

const block = fc.nat(15)
const name = fc.nat(NAMES.length - 1)
const textArb = fc.array(fc.oneof(
  {weight: 1, arbitrary: fc.record({k: fc.constant('text' as const), s: fc.constantFrom('a', 'b c', 'note')})},
  {weight: 3, arbitrary: fc.record({k: fc.constant('name' as const), at: name})},
  {weight: 2, arbitrary: fc.record({k: fc.constant('ref' as const), to: block, form: fc.nat(2)})},
), {maxLength: 3})
const editArb: fc.Arbitrary<Edit> = fc.oneof(
  {weight: 5, arbitrary: fc.record({op: fc.constant('create' as const), parent: block, text: textArb})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('page' as const), parent: block, name})},
  {weight: 3, arbitrary: fc.record({op: fc.constant('content' as const), id: block, text: textArb})},
  {weight: 3, arbitrary: fc.record({op: fc.constantFrom('alias' as const, 'retitle' as const), id: block, name})},
  {weight: 5, arbitrary: fc.record({op: fc.constant('delete' as const), ids: fc.array(block, {minLength: 1, maxLength: 3})})},
  {weight: 7, arbitrary: fc.record({op: fc.constantFrom('note' as const, 'empty' as const, 'deletePage' as const), page: block})},
  {weight: 3, arbitrary: fc.record({op: fc.constant('renamePage' as const), page: block, name})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('mergeIntoPage' as const), page: block, from: block})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('merge' as const), into: block, from: block})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('move' as const), id: block, parent: block})},
  {weight: 1, arbitrary: fc.record({op: fc.constantFrom('indent' as const, 'outdent' as const), id: block})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('reviewer' as const), id: block, target: block})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('split' as const), id: block, at: fc.nat(8)})},
)

interface Session {
  /** `pause`: the page cleanup's delay passes before the next edit. */
  edits: {edit: Edit; pause: boolean}[]
  /** Presses do not wait for what the one before them set off. */
  quick: boolean
}
const sessionArb: fc.Arbitrary<Session & {prngSeed: number}> = fc.record({
  edits: fc.array(fc.record({edit: editArb, pause: fc.boolean()}), {minLength: 1, maxLength: 9}),
  quick: fc.boolean(),
  prngSeed: fc.integer({min: 1, max: 2 ** 31 - 2}),
})

const render = (text: readonly Fragment[], ids: readonly string[]): string => text.map(part => {
  if (part.k === 'text') return part.s
  if (part.k === 'name') return `[[${NAMES[part.at]}]]`
  const id = pick(part.to, ids)
  return [`((${id}))`, `!((${id}))`, `[label](((${id})))`][part.form]
}).join(' ')

// ──── what a person sees ────

/** Block id → its text, place and properties, for the blocks a person made or
 *  changed. */
type State = Record<string, {content: string; parentId: string | null; orderKey: string; properties: Record<string, unknown>}>

let h: TestDb
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
const guard = statefulFuzzGuard()
const reached = {pageRestoredUnderNote: 0, pageRemadeByRedo: 0}

/** Every live block but property rows, which the blocks' cells show. */
const liveBlocks = async (): Promise<BlockData[]> => {
  const rows = (await h.db.getAll<BlockRow>('SELECT * FROM blocks WHERE deleted = 0 ORDER BY id')).map(parseBlockRow)
  const byId = new Map(rows.map(row => [row.id, row]))
  const inPropertyRow = (row: BlockData | undefined): boolean =>
    row !== undefined && (row.isFieldForm === true || inPropertyRow(byId.get(row.parentId ?? '')))
  return rows.filter(row => !inPropertyRow(row))
}
/** A page the pipeline made that still has the name it was made for. */
const isPipelinePage = (row: BlockData): boolean =>
  row.parentId === null && isAliasSeatSlotId(PLAINTEXT_ALIAS_SEATS, row.id, row.content, WS)
/** Names of the pages the pipeline made that something links to or sits under.
 *  One nothing needs may linger, since the cleanup after a page's creation runs
 *  only once. */
const pagesInUse = (rows: readonly BlockData[]): string[] => rows
  .filter(page => isPipelinePage(page)
    && rows.some(row => row.parentId === page.id || row.references.some(ref => ref.id === page.id)))
  .map(page => page.content).sort()
const stateOf = (rows: readonly BlockData[]): State => Object.fromEntries(rows
  .filter(row => !isPipelinePage(row))
  .map(({id, content, parentId, orderKey, properties}) => [id, {content, parentId, orderKey, properties}]))
/** A page the pipeline made may be left over under another name, when `want`
 *  does not have it; a block a person made may not. */
const expectState = (rows: readonly BlockData[], want: State, label: string): void => {
  const state = stateOf(rows)
  for (const id of Object.keys(state)) if (!(id in want) && !id.startsWith(MINTED)) delete state[id]
  expect(state, label).toEqual(want)
}

// ──── a session ────

const applyEdit = async (repo: Repo, edit: Edit): Promise<void> => {
  const rows = await liveBlocks()
  const ids = rows.map(row => row.id)
  const pages = rows.filter(isPipelinePage).map(row => row.id)
  const others = ids.filter(id => id !== ROOT)
  const movable = others.filter(id => id.startsWith(MINTED))
  if (others.length === 0 && ['delete', 'merge', 'split'].includes(edit.op)) return
  if (movable.length === 0 && ['move', 'indent', 'outdent'].includes(edit.op)) return
  switch (edit.op) {
    case 'create':
      await repo.mutate.createChild({
        parentId: pick(edit.parent, ids), position: {kind: 'last'}, content: render(edit.text, ids),
      })
      return
    case 'page':
      await repo.tx(async tx => {
        const id = await tx.create({
          workspaceId: WS, parentId: pick(edit.parent, ids), orderKey: 'a5', content: NAMES[edit.name]!,
        })
        await tx.setProperty(id, aliasesProp, [NAMES[edit.name]!])
      }, {scope: SCOPE})
      return
    case 'content': await repo.mutate.setContent({id: pick(edit.id, ids), content: render(edit.text, ids)}); return
    case 'alias':
      await repo.mutate.setProperty({id: pick(edit.id, ids), schema: aliasesProp, value: [NAMES[edit.name]!]})
      return
    case 'retitle': await repo.mutate.setContent({id: pick(edit.id, ids), content: NAMES[edit.name]!}); return
    case 'delete': {
      const chosen = new Set(edit.ids.map(at => pick(at, others)))
      await repo.tx(async tx => { for (const id of chosen) await tx.run(deleteBlock, {id}) }, {scope: SCOPE})
      return
    }
    case 'note':
      if (pages.length > 0) await repo.mutate.createChild({parentId: pick(edit.page, pages), content: 'note'})
      return
    case 'empty': {
      if (pages.length === 0) return
      const page = pick(edit.page, pages)
      const around = rows.filter(row => row.id !== ROOT
        && (row.parentId === page || row.references.some(ref => ref.id === page)))
      await repo.tx(async tx => { for (const {id} of around) await tx.run(deleteBlock, {id}) }, {scope: SCOPE})
      return
    }
    case 'renamePage':
      if (pages.length > 0) await repo.mutate.setContent({id: pick(edit.page, pages), content: `New ${NAMES[edit.name]}`})
      return
    case 'mergeIntoPage': {
      const lines = others.filter(id => !pages.includes(id))
      if (pages.length === 0 || lines.length === 0) return
      await repo.mutate.merge({intoId: pick(edit.page, pages), fromId: pick(edit.from, lines)})
      return
    }
    case 'deletePage':
      if (pages.length > 0) await repo.mutate.delete({id: pick(edit.page, pages)})
      return
    case 'merge': await repo.mutate.merge({intoId: pick(edit.into, ids), fromId: pick(edit.from, others)}); return
    case 'move':
      await repo.mutate.move({id: pick(edit.id, movable), parentId: pick(edit.parent, ids), position: {kind: 'last'}})
      return
    case 'indent': await repo.mutate.indent({id: pick(edit.id, movable)}); return
    case 'outdent': await repo.mutate.outdent({id: pick(edit.id, movable), scopeRootId: ROOT}); return
    case 'reviewer':
      await repo.mutate.setProperty({id: pick(edit.id, ids), schema: reviewer, value: pick(edit.target, ids)})
      return
    case 'split': {
      const id = pick(edit.id, others)
      const {content} = await h.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])
      const at = edit.at % (content.length + 1)
      await repo.mutate.split({
        id, before: content.slice(0, at), after: content.slice(at), placement: at % 2 ? 'siblingBefore' : 'firstChild',
      })
    }
  }
}

const runSession = async ({edits, quick}: Session, childBacked: boolean): Promise<void> => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, ?)`, [WS, childBacked ? 'children' : null])
  let minted = 0
  const {repo} = createTestRepo({
    db: h.db, user: {id: 'user-1'}, newId: () => mintedId(++minted),
    extensions: [referencesDataExtension, aliasDataExtension, definitionSeedsFacet.of(reviewer, {source: 'test'})],
  })
  const settle = async (delay = 0): Promise<void> => {
    await vi.advanceTimersByTimeAsync(1 + delay)
    await repo.awaitReprojections()
    await repo.awaitProcessors()
  }
  const depth = (): number => repo.undoManager.depths(SCOPE).undo
  try {
    repo.setActiveWorkspaceId(WS)
    // Two pages of the pipeline's are there from the start.
    await repo.tx(async tx => {
      await tx.create({id: ROOT, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'root'})
      for (const [n, linked] of [NAMES[0], NAMES[1]].entries()) {
        await tx.create({workspaceId: WS, parentId: ROOT, orderKey: `a${n}`, content: `see [[${linked}]]`})
      }
    }, {scope: SCOPE, skipUndo: true})
    await settle()

    /** By undo depth: the state there, and the edit that reached it. */
    const states: State[] = [stateOf(await liveBlocks())]
    const trail: string[] = ['nothing']
    for (const {edit, pause} of edits) {
      const before = depth()
      try {
        await applyEdit(repo, edit)
      } catch (err) {
        if (err instanceof TypeError) throw err
        assertLegalKernelRejection(err, JSON.stringify(edit))
      }
      await settle(pause ? CLEANUP_MS : 0)
      if (depth() > before) trail[depth()] = JSON.stringify(edit)
      states[depth()] = stateOf(await liveBlocks())
    }

    const top = depth()
    const lastPages = pagesInUse(await liveBlocks())
    const press = async (action: 'undo' | 'redo', to: number): Promise<void> => {
      const label = `${action} of ${trail[action === 'undo' ? to + 1 : to]}`
      const before = quick ? [] : await liveBlocks()
      try {
        expect(await repo[action](), `${label} acts`).toBe(true)
      } catch (err) {
        throw new Error(`${label} was refused`, {cause: err})
      }
      if (quick) return
      const replayed = await liveBlocks()
      await settle()
      const after = await liveBlocks()
      expectState(after, states[to]!, label)
      const audit = await runConsistencyAudit(h.db, WS, 0, {
        full: {schemas: repo.propertySchemas, activeWorkspaceId: repo.activeWorkspaceId},
      })
      expect(audit.anomalies, `${label}: ${JSON.stringify(audit.checks)}`).toBe(0)
      const had = (rows: readonly BlockData[], id: string): boolean => rows.some(row => row.id === id)
      for (const {id} of after.filter(isPipelinePage)) {
        if (had(before, id)) continue
        if (had(replayed, id) && after.some(row => row.parentId === id)) reached.pageRestoredUnderNote++
        if (action === 'redo' && !had(replayed, id)) reached.pageRemadeByRedo++
      }
    }
    for (let to = top - 1; to >= 0; to--) await press('undo', to)
    await settle(CLEANUP_MS)
    expectState(await liveBlocks(), states[0]!, 'after undoing everything')
    for (let to = 1; to <= top; to++) await press('redo', to)
    await settle(CLEANUP_MS)
    const redone = await liveBlocks()
    expectState(redone, states[top]!, 'after redoing everything')
    expect(pagesInUse(redone), 'pages of the pipeline in use after redoing everything').toEqual(lastPages)
  } finally {
    await settle().catch(() => {})
    await releaseTestRepos([repo])
  }
}

/** A note under a minted page, the page's one link emptied, then linked again:
 *  reaches both shapes the smoke run asserts. */
const PAGE_COMES_AND_GOES: Session & {prngSeed: number} = {
  quick: false,
  prngSeed: 1,
  edits: [
    {op: 'note', page: 0},
    {op: 'empty', page: 0},
    {op: 'create', parent: 0, text: [{k: 'name', at: 2}]},
  ].map(edit => ({edit, pause: true})) as Session['edits'],
}

describe('undo and redo of a session through the references pipeline (fuzz)', () => {
  it.each([
    ['property cells only', false],
    ['property rows', true],
  ])('returns every block to what it was at each step (%s)', async (_, childBacked) => {
    Object.assign(reached, {pageRestoredUnderNote: 0, pageRemadeByRedo: 0})
    await fc.assert(fc.asyncProperty(sessionArb, ({prngSeed, ...session}) => guard.run(prngSeed, async () => {
      vi.useFakeTimers()
      try {
        await runSession(session, childBacked)
      } finally {
        vi.clearAllTimers()
        vi.useRealTimers()
      }
    })), {...fuzzParams(6), examples: [[PAGE_COMES_AND_GOES]]})
    if (!isSmokeTier()) return
    expect(reached.pageRestoredUnderNote, 'an undo that brought a removed page back with a block on it').toBeGreaterThan(0)
    expect(reached.pageRemadeByRedo, 'a redo after which the pipeline made a page again').toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

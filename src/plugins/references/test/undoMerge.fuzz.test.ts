// @vitest-environment node
/**
 * Undo and redo through a real Repo with the references pipeline registered:
 * a person edits some parts of a block, a write that is not on their undo
 * stack edits OTHER parts of the same block, and cmd-Z / cmd-shift-Z must move
 * only the person's parts.
 *
 * `src/data/internals/replayMerge.fuzz.test.ts` covers the merge as a pure
 * function over three rows. What only shows here is what those rows ARE: the
 * entry holds the row as its transaction committed it, and derived columns can
 * be written after that by a post-commit processor.
 *
 * The later write arrives either as an automation transaction or as a raw row
 * write, the shape a synced edit from another device has. Expected values come
 * from the case's own picks: each part has one value per writer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard } from '@/test/fuzz'
import { ChangeScope } from '@/data/api'
import { definitionSeedsFacet } from '@/data/facets.js'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { referencesDataExtension } from '../dataExtension.ts'
import { refTestSeed } from './refTestSeeds.ts'

const WS = 'ws-1'
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

// ──── case ────

type Writer = 'nobody' | 'entry' | 'since'
type Version = 'base' | 'edited'

interface PartSpec {
  writer: Writer
  /** Whether each version of the part names a block. */
  refs: Record<Version, boolean>
}

const PARTS = ['content', 'position', 'plainKey', 'refKey'] as const
type Part = typeof PARTS[number]
type Case = Record<Part, PartSpec> & {
  since: 'automation' | 'synced'
  /** Whether post-commit processors finish before the later write. */
  settledBetween: boolean
}

/** `refs: false` keeps every version of every part free of references, so no
 *  post-commit processor touches the row. */
const caseArb = (refs: boolean): fc.Arbitrary<Case> => {
  const flag = refs ? fc.boolean() : fc.constant(false)
  const part = fc.record({
    writer: fc.constantFrom<Writer>('nobody', 'entry', 'since'),
    refs: fc.record({base: flag, edited: flag}),
  })
  return fc.record({
    content: part,
    position: part,
    plainKey: part,
    refKey: refs ? part : part.map(spec => ({...spec, writer: 'nobody' as const})),
    since: fc.constantFrom<Case['since']>('automation', 'synced'),
    settledBetween: fc.boolean(),
  }).filter(spec =>
    // A reference property changes by naming, or ceasing to name, a block.
    (spec.refKey.writer === 'nobody' || spec.refKey.refs.base !== spec.refKey.refs.edited)
    && PARTS.some(name => spec[name].writer === 'entry')
    && PARTS.some(name => spec[name].writer === 'since'))
}

// ──── harness ────

const reviewer = refTestSeed('reviewer', 'ref')
const guard = statefulFuzzGuard()
let h: TestDb
let repo: Repo
let nextId = 0

beforeAll(async () => {
  h = await createTestDb()
  await resetTestDb(h.db)
})
afterAll(async () => {
  await guard.barrier()
  await h.cleanup()
})

const openRepo = (): void => {
  repo = createTestRepo({
    db: h.db,
    user: {id: 'user-1'},
    extensions: [
      dailyNotesDataExtension, referencesDataExtension, definitionSeedsFacet.of(reviewer, {source: 'test'}),
    ],
  }).repo
  repo.setActiveWorkspaceId(WS)
}

interface Ids { block: string; target: string; home: string; away: string }

/** What a part holds at a version. */
const contentAt = (spec: Case, version: Version, ids: Ids): string =>
  spec.content.refs[version] ? `${version} ((${ids.target}))` : `${version} text`

interface Row { content: string; parentId: string | null; properties: Record<string, unknown>; references: string[] }

/** The settled row when each part holds the given version: what a reader sees,
 *  references included, once post-commit processors are done. */
const settledRow = (spec: Case, ids: Ids, versionOf: (writer: Writer) => Version): Row => {
  const at = (part: Part): Version => versionOf(spec[part].writer)
  const refKeySet = spec.refKey.refs[at('refKey')]
  return {
    content: contentAt(spec, at('content'), ids),
    parentId: at('position') === 'base' ? ids.home : ids.away,
    properties: {
      'test:plain': at('plainKey'),
      ...(refKeySet ? {reviewer: ids.target} : {}),
    },
    references: [
      ...(spec.content.refs[at('content')] ? [`:${ids.target}`] : []),
      ...(refKeySet ? [`reviewer:${ids.target}`] : []),
    ],
  }
}

const readRow = async (id: string): Promise<Row> => {
  const row = await h.db.get<{content: string; parent_id: string | null; properties_json: string; references_json: string}>(
    'SELECT content, parent_id, properties_json, references_json FROM blocks WHERE id = ?', [id])
  const references = JSON.parse(row.references_json) as Array<{id: string; sourceField?: string}>
  return {
    content: row.content,
    parentId: row.parent_id,
    properties: JSON.parse(row.properties_json) as Record<string, unknown>,
    references: references.map(ref => `${ref.sourceField ?? ''}:${ref.id}`).sort(),
  }
}

/** Write the edited version of every part `writer` owns, in one transaction. */
const writeParts = async (spec: Case, ids: Ids, writer: 'entry' | 'since', scope: ChangeScope): Promise<void> => {
  const edited = settledRow(spec, ids, owner => owner === writer ? 'edited' : 'base')
  const owns = (part: Part): boolean => spec[part].writer === writer
  await repo.tx(async tx => {
    if (owns('content')) await tx.update(ids.block, {content: edited.content})
    if (owns('position')) await tx.move(ids.block, {parentId: ids.away, orderKey: 'a5'})
    if (owns('plainKey') || owns('refKey')) {
      const properties = {...(await tx.get(ids.block))!.properties}
      if (owns('plainKey')) properties['test:plain'] = 'edited'
      if (owns('refKey')) {
        delete properties.reviewer
        if ('reviewer' in edited.properties) properties.reviewer = ids.target
      }
      await tx.update(ids.block, {properties})
    }
  }, {scope, description: writer})
}

/** The same edit as another device's synced row: raw, with the references that
 *  device had already derived. */
const syncParts = async (spec: Case, ids: Ids): Promise<void> => {
  const now = await readRow(ids.block)
  const edited = settledRow(spec, ids, owner => owner === 'since' ? 'edited' : 'base')
  const owns = (part: Part): boolean => spec[part].writer === 'since'
  const properties = {...now.properties}
  if (owns('plainKey')) properties['test:plain'] = 'edited'
  if (owns('refKey')) {
    delete properties.reviewer
    if ('reviewer' in edited.properties) properties.reviewer = ids.target
  }
  const refsOf = (row: Row, field: string) => row.references.filter(ref => ref.startsWith(field))
  const references = [
    ...refsOf(owns('content') ? edited : now, ':').map(() => ({id: ids.target, alias: ids.target})),
    ...refsOf(owns('refKey') ? edited : now, 'reviewer:')
      .map(() => ({id: ids.target, alias: ids.target, sourceField: 'reviewer'})),
  ]
  await h.db.writeTransaction(async tx => {
    await tx.execute(
      'UPDATE blocks SET content = ?, parent_id = ?, properties_json = ?, references_json = ? WHERE id = ?',
      [
        owns('content') ? edited.content : now.content,
        owns('position') ? edited.parentId : now.parentId,
        JSON.stringify(properties), JSON.stringify(references), ids.block,
      ])
  })
}

const settle = async (): Promise<void> => {
  await repo.awaitReprojections()
  await repo.awaitProcessors()
}

const runCase = async (spec: Case): Promise<void> => {
  const ids: Ids = {block: uuid(++nextId), target: uuid(++nextId), home: uuid(++nextId), away: uuid(++nextId)}
  const base = settledRow(spec, ids, () => 'base')
  await repo.tx(async tx => {
    for (const id of [ids.target, ids.home, ids.away]) {
      await tx.create({id, workspaceId: WS, parentId: null, orderKey: 'a0', content: ''})
    }
    await tx.create({
      id: ids.block, workspaceId: WS, parentId: ids.home, orderKey: 'a0',
      content: base.content, properties: base.properties,
    })
  }, {scope: ChangeScope.BlockDefault, description: 'seed'})
  await settle()
  expect(await readRow(ids.block)).toEqual(base)
  repo.undoManager.clear()

  await writeParts(spec, ids, 'entry', ChangeScope.BlockDefault)
  // A synced row carries settled references, so it only ever follows them.
  if (spec.settledBetween || spec.since === 'synced') await settle()
  if (spec.since === 'automation') await writeParts(spec, ids, 'since', ChangeScope.Automation)
  else await syncParts(spec, ids)
  await settle()
  const both = settledRow(spec, ids, writer => writer === 'nobody' ? 'base' : 'edited')
  expect(await readRow(ids.block)).toEqual(both)
  expect(repo.undoManager.depths(ChangeScope.BlockDefault)).toEqual({undo: 1, redo: 0})

  expect(await repo.undo()).toBe(true)
  await settle()
  expect(await readRow(ids.block), 'after undo')
    .toEqual(settledRow(spec, ids, writer => writer === 'since' ? 'edited' : 'base'))

  expect(await repo.redo()).toBe(true)
  await settle()
  expect(await readRow(ids.block), 'after redo').toEqual(both)
}

// ──── properties ────

describe('undo merge through the references pipeline (fuzz)', () => {
  it('moves only the parts the person edited when no part names a block', async () => {
    openRepo()
    await fc.assert(
      fc.asyncProperty(caseArb(false), spec => guard.run(null, () => runCase(spec))),
      fuzzParams(40),
    )
  }, fuzzTestTimeout())

  it('moves only the parts the person edited when parts name other blocks', async () => {
    openRepo()
    await fc.assert(
      fc.asyncProperty(caseArb(true), spec => guard.run(null, () => runCase(spec))),
      fuzzParams(40),
    )
  }, fuzzTestTimeout())
})

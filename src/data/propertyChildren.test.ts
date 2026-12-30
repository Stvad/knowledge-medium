// @vitest-environment node
/**
 * Properties-as-blocks slice B1 (docs/properties-as-blocks-migration.html §5/§6/§9): dual-writing
 * `tx.setProperty`, the project/materialize processor pair, and the
 * `childrenOf` visible-children exclusion — all gated on the per-workspace
 * flip column (`workspaces.properties_migration`), dormant at 'cell'.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, CodecError, codecs, defineProperty, defineSameTxProcessor, propertyValue, type AnyPropertySchema, type BlockData, type PropertySchema, type Tx } from '@/data/api'
import { keyAtStart, keysBetween } from './orderKey'
import { propertyFieldContent } from './propertyChildren'
import { reconcileFieldValueChildren, withPendingMembersKept } from './internals/propertyChildrenProcessor'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { contentReferencePrefillsFacet, projectedPropertyDefinitionsFacet, sameTxProcessorsFacet } from '@/data/facets'
import { kernelDataExtension } from '@/data/kernelDataExtension.js'
import { resolveFacetRuntimeSync } from '@/facets/facet.js'
import { exactBlockRefPrefill } from '@/plugins/references/contentPrefill'
import { parseBlockRefs, parseReferences } from '@/plugins/references/referenceParser'
import { foldBlocksInTx, mergeBlocksInTx } from './blockMerge'
import type { Repo } from './repo'
import {
  awaitsReferenceTarget,
  scalarValueRow,
  childContentsToEncodedPropertyValue,
  convertValueChildContent,
  encodedPropertyValueToChildContents,
  encodedToValueChildContent,
  propertyCellValueRejection,
  valueChildContentToEncoded,
  type ValueChildConversion,
} from './propertyChildren'
import {
  reprojectOwnersForRowStates,
  type ProjectableRow,
} from './internals/propertyChildrenProcessor'
import { propertyDefinitionBlockId } from './definitionSeeds'
import { deleteSubtreeInTx } from './subtreeDelete'
import { addBlockTypeToProperties, aliasesProp, blockTypeLabelProp, typesProp } from './properties'
import { BLOCK_TYPE_TYPE } from './blockTypes'
import { kernelValuePresetCoresById } from './kernelValuePresetCores'

/** One scalar value's child content. Every schema in this file is
 *  single-valued, so grain and property value are the same thing here. */
const propertyValueToChildContent = <T>(
  schema: PropertySchema<T>,
  value: T,
): string => encodedToValueChildContent(schema, schema.codec.encode(value))

const WS = 'ws-prop-children'
const STATUS_FIELD_ID = 'field-status-children'
/** A synthetic block id for values that LOOK like references. All-2s, so it
 *  is plainly not a real graph id — it only has to be UUID-shaped. */
const SAMPLE_UUID = '22222222-2222-4222-8222-222222222222'

const statusSchema = defineProperty('status', {
  codec: codecs.string,
  defaultValue: '',
  changeScope: ChangeScope.BlockDefault,
})

let sharedDb: TestDb
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { await resetTestDb(sharedDb.db) })

const seedWorkspace = async (
  propertiesMigration: string | null,
): Promise<void> => {
  await sharedDb.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, ?, ?, 1, 1, 'none', NULL, ?)`,
    [WS, 'test ws', 'user-1', propertiesMigration],
  )
}

/** Publish one projected property definition into `repo`'s facet runtime.
 *  Contributions bucket by (sourceId, workspaceId), so each call ADDS a
 *  definition rather than replacing the ones before it. */
const registerDefinition = (
  repo: Repo,
  sourceId: string,
  fieldId: string,
  schema: AnyPropertySchema,
): void => {
  repo.setRuntimeContributions(
    projectedPropertyDefinitionsFacet,
    sourceId,
    [{
      metadata: {
        fieldId, workspaceId: WS, createdAt: 1,
        name: schema.name, changeScope: schema.changeScope,
        hidden: false, origin: 'user' as const,
      },
      schema,
    }],
    {workspaceId: WS},
  )
}

const setup = (): Repo => {
  const {repo} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
  repo.setActiveWorkspaceId(WS)
  registerDefinition(repo, 'test-status-definition', STATUS_FIELD_ID, statusSchema)
  return repo
}

/** Definition-block stand-in so the SQL visible-children predicate (which
 *  binds definition-ness to `block_types`) recognizes the fieldId. */
const seedDefinitionBlock = async (repo: Repo): Promise<void> => {
  await repo.tx(async tx => {
    await tx.create({
      id: STATUS_FIELD_ID, workspaceId: WS, parentId: null, orderKey: 'zz',
      content: 'status', properties: {types: ['property-schema']},
    })
  }, {scope: ChangeScope.BlockDefault})
}

const createBlock = async (repo: Repo, id: string, content = ''): Promise<void> => {
  await repo.tx(async tx => {
    await tx.create({id, workspaceId: WS, parentId: null, orderKey: `k-${id}`, content})
  }, {scope: ChangeScope.BlockDefault})
}

interface ChildRow {
  id: string
  content: string
  order_key: string
  reference_target_id: string | null
  deleted: number
}

const childrenRows = async (parentId: string): Promise<ChildRow[]> =>
  sharedDb.db.getAll<ChildRow>(
    `SELECT id, content, order_key, reference_target_id, deleted FROM blocks
      WHERE parent_id = ? ORDER BY order_key, id`,
    [parentId],
  )

const liveFieldRowsFor = (fieldId: string) =>
  async (parentId: string): Promise<ChildRow[]> =>
    (await childrenRows(parentId)).filter(
      r => r.deleted === 0 && r.reference_target_id === fieldId,
    )

const liveFieldRows = liveFieldRowsFor(STATUS_FIELD_ID)

const bagOf = async (id: string): Promise<Record<string, unknown>> => {
  const row = await sharedDb.db.get<{properties_json: string}>(
    'SELECT properties_json FROM blocks WHERE id = ?', [id],
  )
  return JSON.parse(row.properties_json) as Record<string, unknown>
}

const cellValue = async (id: string): Promise<unknown> =>
  (await bagOf(id))[statusSchema.name]

const referencesOf = async (id: string): Promise<unknown> => {
  const row = await sharedDb.db.get<{references_json: string}>(
    'SELECT references_json FROM blocks WHERE id = ?', [id],
  )
  return JSON.parse(row.references_json) as unknown
}

/** What the escaped envelope must BE, rather than how it is spelled: it carries
 *  the value back, and carries no span OPENER. Asserting the spelling instead
 *  would only prove `escapeContent` agrees with a copy of itself.
 *
 *  The opener check is deliberately stronger than asking the whole-block parser
 *  whether the content is a reference: every span form in EITHER reader has to
 *  open with `[` or `(`, so no opener means no span for the inline reader
 *  either — and that reader is the one a rename or merge rewrites through. */
const expectEscapedEnvelope = (schema: typeof statusSchema, value: string, content: string): void => {
  expect(content).not.toBe(value)
  expect(content).not.toMatch(/[[(]/)
  expect(valueChildContentToEncoded(schema, content)).toBe(value)
}

describe('awaitsReferenceTarget', () => {
  const refs = defineProperty('refs', {codec: codecs.refList(), defaultValue: [], changeScope: ChangeScope.BlockDefault})
  const ref = defineProperty('ref', {codec: codecs.ref(), defaultValue: '', changeScope: ChangeScope.BlockDefault})
  const words = defineProperty('words', {codec: codecs.list(codecs.string), defaultValue: [], changeScope: ChangeScope.BlockDefault})

  it.each([
    ['an unstamped named member', refs, '[[Name]]', null, true],
    ['an unstamped named scalar', ref, '[[Name]]', null, true],
    ['a stamped named member', refs, '[[Name]]', 'target', false],
    // An id form decodes textually, before any stamp.
    ['an id member', refs, '((target))', null, false],
    // A marked row is a field row once its bit is stamped, never a value.
    ['a marked row', refs, '::[[Name]]', null, false],
    // Only a `ref` member reads the stamp; for text, `[[Name]]` is the value.
    ['named text in a string list', words, '[[Name]]', null, false],
    ['prose', refs, 'Name', null, false],
  ] as const)('%s', (_case, schema, content, referenceTargetId, expected) => {
    expect(awaitsReferenceTarget(schema, {content, referenceTargetId})).toBe(expected)
  })
})

describe('withPendingMembersKept', () => {
  it.each([
    ['an absent key takes the projection', undefined, ['a'], [], ['a']],
    ['a list keeps a member the projection lacks', ['a', 'b'], ['a'], [], ['a', 'b']],
    ['a list is never emptied', ['a'], [], [], ['a']],
    ['a list is never unset', ['a'], undefined, [], ['a']],
    ['a malformed list cell is kept as it is', 'a', ['b'], [], 'a'],
    ['a list gains a projected member, after its own', ['a', 'b'], ['c', 'a'], [], ['a', 'b', 'c']],
    ['a list keeps its order when nothing is added', ['b', 'a'], ['a', 'b'], [], ['b', 'a']],
    ['copies are counted', ['a'], ['a', 'a'], [], ['a', 'a']],
    ['a removed member leaves', ['a', 'c'], [], ['a'], ['c']],
    ['a rewritten member is replaced', ['a', 'c'], ['b'], ['a'], ['c', 'b']],
    ['a member removed and still projected stays in place', ['a', 'c'], ['a'], ['a'], ['a', 'c']],
    ['one removed copy leaves one copy', ['a', 'a', 'c'], [], ['a'], ['a', 'c']],
  ] as const)('%s', (_case, stored, projected, removed, expected) => {
    expect(withPendingMembersKept(stored, projected, removed)).toEqual(expected)
  })
})

describe('dormant at properties_migration = cell', () => {
  it('setProperty writes the cell only — no field rows', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('done')
    expect(await childrenRows('p')).toEqual([])
  })

  it('raw cell writes do not materialize children', async () => {
    await seedWorkspace(null) // column absent → reads as 'cell'
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.update('p', {properties: {[statusSchema.name]: 'done'}}),
      {scope: ChangeScope.BlockDefault})

    expect(await childrenRows('p')).toEqual([])
  })
})

describe('flipped workspace (properties_migration = children)', () => {
  it('setProperty dual-writes: field row + value child + cell, one undo step', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('done')
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    // Field rows are the MARKED canonical form (`::((fieldId))`, §7 grammar
    // box) — id-addressed and rename-stable.
    expect(fields[0]!.content).toBe(`::((${STATUS_FIELD_ID}))`)
    const values = await childrenRows(fields[0]!.id)
    expect(values.filter(v => v.deleted === 0)).toHaveLength(1)
    expect(values[0]!.content).toBe('done')

    // One undo step reverts the whole dual-write.
    await repo.undo(ChangeScope.BlockDefault)
    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })


  it('an undo of a value edit, after an unset made off the stack, leaves cell and children agreeing', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'v1'), {scope: ChangeScope.BlockDefault})
    repo.undoManager.clear()
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'v2'), {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.unsetProperty('p', statusSchema), {scope: ChangeScope.BlockDefault, skipUndo: true})

    await repo.undo().catch(() => false)
    expect({cell: await cellValue('p'), fields: (await liveFieldRows('p')).length}).toEqual({cell: undefined, fields: 0})
  })

  it('rejects a raw cell write whose value does not decode (no silent cell/child divergence)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    // Establish a valid materialized value first.
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBe('done')

    // A raw whole-bag write of an UNDECODABLE value (null for a non-null
    // string codec) — the kind of mistake setProperty can't produce. It must
    // be REJECTED, not silently skipped: the old skip left the cell = null
    // while the value child stayed 'done', diverging forever (PROJECT never
    // reconciles a raw `properties` write).
    await expect(
      repo.tx(tx => tx.update('p', {properties: {[statusSchema.name]: null}}),
        {scope: ChangeScope.BlockDefault}),
    ).rejects.toThrow(/does not decode/)

    // Rolled back atomically: the prior valid value survives in BOTH forms.
    expect(await cellValue('p')).toBe('done')
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    const values = (await childrenRows(fields[0]!.id)).filter(v => v.deleted === 0)
    expect(values).toHaveLength(1)
    expect(values[0]!.content).toBe('done')
  })

  it('re-setting the property updates the ONE value child (no duplicates)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'draft'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})

    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    const values = (await childrenRows(fields[0]!.id)).filter(v => v.deleted === 0)
    expect(values).toHaveLength(1)
    expect(values[0]!.content).toBe('done')
    expect(await cellValue('p')).toBe('done')
  })

  const eagerSets = [
    ['setProperty', (tx: Tx, value: string) => tx.setProperty('p', statusSchema, value)],
    ['setProperties', (tx: Tx, value: string) =>
      tx.setProperties('p', {set: [propertyValue(statusSchema, value)]})],
  ] as const

  // The cell is derived, so a write equal to it can still owe the children.
  describe.each(eagerSets)('%s of the value the cell already holds', (_, write) => {
    it('materializes it when no field row backs the cell (#1209)', async () => {
      await seedWorkspace('children')
      const repo = setup()
      await createBlock(repo, 'p')
      // Sync-shaped: no processor runs, so nothing materializes the key.
      await sharedDb.db.execute(
        'UPDATE blocks SET properties_json = ? WHERE id = ?',
        [JSON.stringify({[statusSchema.name]: 'done'}), 'p'],
      )
      expect(await liveFieldRows('p')).toEqual([])

      await repo.tx(tx => write(tx, 'done'), {scope: ChangeScope.BlockDefault})

      const fields = await liveFieldRows('p')
      expect(fields).toHaveLength(1)
      const values = (await childrenRows(fields[0]!.id)).filter(v => v.deleted === 0)
      expect(values.map(v => v.content)).toEqual(['done'])
    })

    it('wins over a value-child edit earlier in the same tx', async () => {
      await seedWorkspace('children')
      const repo = setup()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', statusSchema, 'draft'),
        {scope: ChangeScope.BlockDefault})
      const [field] = await liveFieldRows('p')
      const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)

      // The cell still says `draft` when the write runs: PROJECT folds the
      // child edit back only after the tx body returns.
      await repo.tx(async tx => {
        await tx.update(value!.id, {content: 'shipped'})
        await write(tx, 'draft')
      }, {scope: ChangeScope.BlockDefault})

      expect(await cellValue('p')).toBe('draft')
      const values = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
      expect(values.map(v => v.content)).toEqual(['draft'])
    })

    it('is still a no-op on an owner deleted with its children', async () => {
      await seedWorkspace('children')
      const repo = setup()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => deleteSubtreeInTx(tx, 'p'), {scope: ChangeScope.BlockDefault})

      // No live row may sit under a tombstone, so converging here would throw.
      await repo.tx(tx => write(tx, 'done'), {scope: ChangeScope.BlockDefault})

      expect((await childrenRows('p')).filter(r => r.deleted === 0)).toEqual([])
    })
  })

  it.each(eagerSets)('%s of a NEW value still writes a deleted owner', async (_, write) => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})

    await repo.tx(tx => write(tx, 'shipped'), {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('shipped')
  })

  it('setProperties deletes no field row for an unset that changes nothing the cell shows', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    // Sync-shaped: the cell lost the key with no processor to reconcile it.
    await sharedDb.db.execute('UPDATE blocks SET properties_json = ? WHERE id = ?', ['{}', 'p'])

    await repo.tx(tx => tx.setProperties('p', {unset: [statusSchema]}),
      {scope: ChangeScope.BlockDefault})

    expect(await liveFieldRows('p')).toHaveLength(1)
  })

  it('the same-tx projection is idempotent — the cell is written once per tx', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await sharedDb.db.execute('DELETE FROM row_events')

    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})

    // §5 invariant 1 (idempotence): project recomputes the cell from the
    // fresh children, finds it equal, and skips — the parent logs exactly
    // ONE update event (the setProperty cell write), not a second from the
    // processor pair ping-ponging.
    const parentUpdates = await sharedDb.db.getAll<{id: number}>(
      `SELECT id FROM row_events WHERE block_id = 'p' AND kind = 'update'`,
    )
    expect(parentUpdates).toHaveLength(1)
  })

  it('editing the value child in the tree reprojects the parent cell', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'draft'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)

    await repo.tx(tx => tx.update(value!.id, {content: 'shipped'}),
      {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBe('shipped')
  })

  it('deleting the field row in the tree removes the cell key', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'draft'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')

    await repo.tx(tx => tx.delete(field!.id), {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBeUndefined()
  })

  /** #1083: the projection pass is fed the BEFORE and AFTER of every changed
   *  row, and both sides of one change share a parent — so a pass that reads
   *  the parent per row state pays for the same point read twice on a single
   *  edit, and 2N times for an N-row tx whose rows are siblings. The read is
   *  what classifies the row (value child of a field row, or not), so it
   *  cannot be skipped from row-local data; reading it once per parent is the
   *  whole of the saving. Asserted per parent id, not as a total, so an
   *  unrelated read added elsewhere in the pass does not redden this. */
  it('reads each parent once per pass, however many row states share it', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'draft'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    // Move the value child out from under the cell with a RAW write, which
    // fires no processor — so the pass below is the only thing that can bring
    // the cell to 'shipped', and an assertion on it observes a change instead
    // of re-reading what `setProperty` already left there.
    await sharedDb.db.execute('UPDATE blocks SET content = ? WHERE id = ?',
      [propertyValueToChildContent(statusSchema, 'shipped'), value!.id])
    expect(await cellValue('p')).toBe('draft')

    const reads: string[] = []
    await repo.tx(async tx => {
      const counting = new Proxy(tx, {
        get: (target, prop, receiver) => {
          const member = Reflect.get(target, prop, receiver)
          if (prop !== 'get') {
            return typeof member === 'function' ? member.bind(target) : member
          }
          return (id: string) => { reads.push(id); return tx.get(id) }
        },
      })
      const rowState: ProjectableRow = {
        id: value!.id, parentId: field!.id, workspaceId: WS,
        referenceTargetId: null, isFieldForm: false,
      }
      // The shape one content edit produces: the same row, twice.
      await reprojectOwnersForRowStates(
        counting, [rowState, rowState],
        {resolveFieldSchema: fieldId => fieldId === STATUS_FIELD_ID ? statusSchema : undefined},
        'full',
      )
    }, {scope: ChangeScope.BlockDefault})

    expect(reads.filter(id => id === field!.id)).toEqual([field!.id])
    // The memoized row is the one the classification actually used: had it come
    // back wrong, the value child would not have been recognized as one and the
    // cell would still hold the pre-pass value.
    expect(await cellValue('p')).toBe('shipped')
  })
})

/** #688: a string value the content column cannot hold AS ITSELF. Both shapes
 *  survive the cell era (`properties_json` is JSON) and were destroyed by the
 *  flip — the reason this is a must-fix BEFORE the first workspace flips.
 *  End-to-end because the loss is not in the codec pair: encode and decode
 *  agreed, and the value disappeared between them, in the derive processor and
 *  the projection's value-set filter. */
describe('flipped workspace: string values that verbatim content would destroy (#688)', () => {
  const valueRows = async (parentId: string): Promise<Array<{
    id: string
    content: string
    is_field_form: number | null
    reference_target_id: string | null
    deleted: number
  }>> => {
    const [field] = await liveFieldRows(parentId)
    return sharedDb.db.getAll(
      `SELECT id, content, is_field_form, reference_target_id, deleted
         FROM blocks WHERE parent_id = ?`,
      [field!.id],
    )
  }

  // The headline shape: content that IS the §7 marked field form. The derive
  // stamps `is_field_form`, `isFieldValueChild` drops the row from the value
  // set, and the projection unsets the owner's key — silently.
  it('a `::((id))` value keeps the property, and its row stays a VALUE not a field row', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    const value = `::((${SAMPLE_UUID}))`

    await repo.tx(tx => tx.setProperty('p', statusSchema, value),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe(value)
    const values = (await valueRows('p')).filter(v => v.deleted === 0)
    expect(values).toHaveLength(1)
    // Escaped, so the derive reads it as prose: the bit is what the value-set
    // filter keys on, and the whole loss followed from it being stamped.
    expect(values[0]!.is_field_form).not.toBe(1)
    expectEscapedEnvelope(statusSchema, value, values[0]!.content)
  })

  // An UNMARKED span never set the bit, so it never dropped the key — it
  // stamped `reference_target_id` instead, making a string value a live
  // reference that reference maintenance rewrites. Escaped for that reason,
  // and pinned so a narrowing of the predicate to just the marked form shows up.
  it('an unmarked `((id))` value is stored as text, not as a reference', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    const value = `((${SAMPLE_UUID}))`

    await repo.tx(tx => tx.setProperty('p', statusSchema, value),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe(value)
    const values = (await valueRows('p')).filter(v => v.deleted === 0)
    expect(values[0]!.reference_target_id ?? null).toBeNull()
  })

  // The second shape (bead comment): the cell keeps the character, the
  // content column returns U+FFFD, and the projection writes the mangled
  // spelling back over the cell as authoritative.
  it.each([
    ['lone high surrogate', 'a\uD800b'],
    ['lone low surrogate', 'a\uDC00b'],
    ['NUL', 'a\u0000b'],
  ])('a %s survives instead of projecting back as U+FFFD', async (_kind, value) => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')

    await repo.tx(tx => tx.setProperty('p', statusSchema, value),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe(value)
    expect(await cellValue('p')).not.toContain('�')
  })

  // The scope line for the escape: it engages only for values verbatim content
  // cannot hold. A well-formed emoji is a surrogate PAIR, and padding, other control
  // characters and newlines all round-trip the column verbatim (measured), so
  // none of them are escaped — the tree keeps showing the value as itself.
  it.each([
    ['an emoji (a valid surrogate pair)', 'a😀b'],
    ['padding', '  padded  '],
    ['a newline', 'a\r\nb'],
  ])('leaves %s verbatim — the escape is not a blanket re-encoding', async (_name, value) => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')

    await repo.tx(tx => tx.setProperty('p', statusSchema, value),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe(value)
    const values = (await valueRows('p')).filter(v => v.deleted === 0)
    expect(values[0]!.content).toBe(value)
  })

  // The projection is the half that actually lost the value, so drive it on
  // its own: an unrelated edit under the field row reprojects the cell from
  // the value children, and must reconstruct the same string.
  it('reprojects the escaped value unchanged when the field row is touched again', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    const value = `::((${SAMPLE_UUID}))`
    await repo.tx(tx => tx.setProperty('p', statusSchema, value),
      {scope: ChangeScope.BlockDefault})

    const [field] = await liveFieldRows('p')
    await repo.tx(tx => tx.update(field!.id, {content: field!.content}),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe(value)
  })
})

describe('tx.unsetProperty', () => {
  it('cell workspace: removes just the key, no children involved', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.unsetProperty('p', statusSchema),
      {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBeUndefined()
    expect(await childrenRows('p')).toEqual([])
  })

  it('flipped workspace: removes the cell key AND soft-deletes the field-row subtree, one undo step', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toHaveLength(1)

    await repo.tx(tx => tx.unsetProperty('p', statusSchema),
      {scope: ChangeScope.BlockDefault})
    // Cell key gone; unsetProperty eagerly soft-deleted the field-row subtree.
    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])

    // One undo restores both the cell key and the field-row subtree.
    await repo.undo(ChangeScope.BlockDefault)
    expect(await cellValue('p')).toBe('done')
    expect(await liveFieldRows('p')).toHaveLength(1)
  })

  it('is a targeted delete — an unrelated sibling key survives (no whole-bag clobber)', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'p')
    // Seed two keys via one raw bag write, then unset only `status`.
    await repo.tx(tx => tx.update('p', {properties: {[statusSchema.name]: 'done', other: 'keep'}}),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.unsetProperty('p', statusSchema),
      {scope: ChangeScope.BlockDefault})
    const bag = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', ['p'],
    )
    expect(JSON.parse(bag.properties_json)).toEqual({other: 'keep'})
  })

  it('is a no-op when the key is already absent', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'p')
    await sharedDb.db.execute('DELETE FROM row_events')
    await repo.tx(tx => tx.unsetProperty('p', statusSchema),
      {scope: ChangeScope.BlockDefault})
    // No write → the no-WHEN update row_event trigger never fires for `p`.
    const updates = await sharedDb.db.getAll<{id: number}>(
      `SELECT id FROM row_events WHERE block_id = 'p' AND kind = 'update'`,
    )
    expect(updates).toEqual([])
  })

  it('flipped: setProperty then unsetProperty on the SAME key in one tx removes value AND children (no resurrection)', async () => {
    // Regression: setProperty writes children EAGERLY, so the removal must also
    // be eager. A removal that only trusts the deferred single-pass MATERIALIZE
    // net-diff sees `absent -> absent` for a key set-then-unset in one tx, never
    // deletes the eager children, and PROJECT reprojects the value back.
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.setProperty('p', statusSchema, 'done')
      await tx.unsetProperty('p', statusSchema)
    }, {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('flipped: setProperty then setProperties({unset}) on the SAME key in one tx removes value AND children', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.setProperty('p', statusSchema, 'done')
      await tx.setProperties('p', {unset: [statusSchema]})
    }, {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })
})

describe('tx.setProperties (batch set + unset)', () => {
  const PRIORITY_FIELD_ID = 'field-priority-children'
  const prioritySchema = defineProperty<string>('priority', {
    codec: codecs.string,
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })

  const setupWithTwo = async (migration: string): Promise<Repo> => {
    await seedWorkspace(migration)
    const repo = setup()
    registerDefinition(repo, 'test-priority-definition', PRIORITY_FIELD_ID, prioritySchema)
    return repo
  }

  const priorityFieldRows = liveFieldRowsFor(PRIORITY_FIELD_ID)

  it('cell workspace: applies set + unset in ONE bag rewrite', async () => {
    const repo = await setupWithTwo('cell')
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'old'),
      {scope: ChangeScope.BlockDefault})
    await sharedDb.db.execute('DELETE FROM row_events')

    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(prioritySchema, 'high')],
      unset: [statusSchema],
    }), {scope: ChangeScope.BlockDefault})

    const bag = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', ['p'],
    )
    expect(JSON.parse(bag.properties_json)).toEqual({priority: 'high'})
    // ONE bag write for the whole batch (not one per key).
    const updates = await sharedDb.db.getAll<{id: number}>(
      `SELECT id FROM row_events WHERE block_id = 'p' AND kind = 'update'`,
    )
    expect(updates).toHaveLength(1)
  })

  it('a set value that is ALSO unset is discarded, not encoded — an invalid discarded value does not abort the clear', async () => {
    const countSchema = defineProperty<number>('count', {
      codec: codecs.number,
      defaultValue: 0,
      changeScope: ChangeScope.BlockDefault,
    })
    const repo = await setupWithTwo('cell')
    registerDefinition(repo, 'test-count-definition', 'field-count-children', countSchema)
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', countSchema, 5),
      {scope: ChangeScope.BlockDefault})

    // `NaN` is invalid for the number codec (encode throws). Because `count` is
    // ALSO unset in the same batch, the discarded set value must be skipped
    // rather than encoded — otherwise the whole batch throws instead of applying
    // the explicit clear. unset wins.
    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(countSchema, Number.NaN)],
      unset: [countSchema],
    }), {scope: ChangeScope.BlockDefault})

    const bag = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', ['p'],
    )
    expect(JSON.parse(bag.properties_json)).toEqual({})
  })

  it('does not clobber a sibling key absent from the batch', async () => {
    const repo = await setupWithTwo('cell')
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.update('p', {properties: {[statusSchema.name]: 'done', keep: 'me'}}),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(prioritySchema, 'high')],
      unset: [statusSchema],
    }), {scope: ChangeScope.BlockDefault})
    const bag = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', ['p'],
    )
    expect(JSON.parse(bag.properties_json)).toEqual({keep: 'me', priority: 'high'})
  })

  it('unset wins when a key is in BOTH set and unset', async () => {
    const repo = await setupWithTwo('cell')
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(statusSchema, 'done')],
      unset: [statusSchema],
    }), {scope: ChangeScope.BlockDefault})
    expect(await cellValue('p')).toBeUndefined()
  })

  it('flipped workspace: sets create children, unsets soft-delete them, in one tx', async () => {
    const repo = await setupWithTwo('children')
    await createBlock(repo, 'p')
    // Seed both keys as children.
    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(statusSchema, 'done'), propertyValue(prioritySchema, 'high')],
    }), {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toHaveLength(1)      // status field row
    expect(await priorityFieldRows('p')).toHaveLength(1)  // priority field row

    // One batch that updates status and clears priority.
    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(statusSchema, 'archived')],
      unset: [prioritySchema],
    }), {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('archived')
    expect(await priorityFieldRows('p')).toEqual([])       // eagerly deleted by the unset half
    const statusValues = (await childrenRows((await liveFieldRows('p'))[0]!.id))
      .filter(v => v.deleted === 0)
    expect(statusValues.map(v => v.content)).toEqual(['archived'])
  })

  it('flipped workspace: unset wins over set on the SAME pre-existing key — child deleted, not recreated', async () => {
    // The delete-then-skip-create seam: a key with LIVE children, named in both
    // set and unset of one batch. The unset half must delete the field row and
    // the set half must NOT recreate it (unsetNames guard).
    const repo = await setupWithTwo('children')
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toHaveLength(1)

    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(statusSchema, 'ignored')],
      unset: [statusSchema],
    }), {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBeUndefined()      // unset wins in the cell
    expect(await liveFieldRows('p')).toEqual([])       // field row deleted, no recreate
  })

  it('is a net no-op when the batch leaves the bag unchanged', async () => {
    const repo = await setupWithTwo('cell')
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    await sharedDb.db.execute('DELETE FROM row_events')
    // Set status to its current value and unset an absent key → no net change.
    await repo.tx(tx => tx.setProperties('p', {
      set: [propertyValue(statusSchema, 'done')],
      unset: [prioritySchema],
    }), {scope: ChangeScope.BlockDefault})
    const updates = await sharedDb.db.getAll<{id: number}>(
      `SELECT id FROM row_events WHERE block_id = 'p' AND kind = 'update'`,
    )
    expect(updates).toEqual([])
  })
})

describe('flipped workspace — ref-typed property values are editable `((id))` (#16)', () => {
  const RELATED_FIELD_ID = 'field-related-children'
  const relatedSchema = defineProperty<string>('related', {
    codec: codecs.ref(),
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })

  const setupWithRef = async (): Promise<Repo> => {
    await seedWorkspace('children')
    const repo = setup()
    // A second projected definition alongside `status`, ref-typed.
    registerDefinition(repo, 'test-related-definition', RELATED_FIELD_ID, relatedSchema)
    return repo
  }

  const relatedCell = async (id: string): Promise<unknown> =>
    (await bagOf(id))[relatedSchema.name]

  const relatedValueChild = async (parentId: string): Promise<ChildRow | undefined> => {
    const fields = (await childrenRows(parentId)).filter(
      r => r.deleted === 0 && r.reference_target_id === RELATED_FIELD_ID,
    )
    if (fields.length === 0) return undefined
    return (await childrenRows(fields[0]!.id)).find(v => v.deleted === 0)
  }

  it('stores the value child as `((target))` while the cell keeps the bare id', async () => {
    const repo = await setupWithRef()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', relatedSchema, 'target-xyz'),
      {scope: ChangeScope.BlockDefault})

    const value = await relatedValueChild('p')
    // The tree shows a real, clickable/editable block reference...
    expect(value?.content).toBe('((target-xyz))')
    // ...DERIVE stamped its column (so it's a ref to reference maintenance)...
    expect(value?.reference_target_id).toBe('target-xyz')
    // ...and the synced cell keeps the bare id.
    expect(await relatedCell('p')).toBe('target-xyz')
  })


  it('re-projects the cell from the column when the ref is retargeted in the tree', async () => {
    const repo = await setupWithRef()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', relatedSchema, 'target-xyz'),
      {scope: ChangeScope.BlockDefault})
    const value = await relatedValueChild('p')

    await repo.tx(tx => tx.update(value!.id, {content: '((target-abc))'}),
      {scope: ChangeScope.BlockDefault})
    expect(await relatedCell('p')).toBe('target-abc')
  })

  it('typing prose into a ref value unsets the cell key but preserves the row', async () => {
    const repo = await setupWithRef()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', relatedSchema, 'target-xyz'),
      {scope: ChangeScope.BlockDefault})
    const value = await relatedValueChild('p')

    // "people will type text into ref properties, like logs" — the graceful path.
    await repo.tx(tx => tx.update(value!.id, {content: 'saw a bug in prod today'}),
      {scope: ChangeScope.BlockDefault})

    expect(await relatedCell('p')).toBeUndefined()
    const survivor = await relatedValueChild('p')
    expect(survivor?.content).toBe('saw a bug in prod today')
    expect(survivor?.reference_target_id).toBeNull()
  })

  it('projects a named ref without rewriting the authored wikilink', async () => {
    const repo = await setupWithRef()
    await createBlock(repo, 'p')
    await createBlock(repo, 'named-target')
    await repo.tx(tx => tx.setProperty('named-target', aliasesProp, ['Named target']),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', relatedSchema, 'target-before'),
      {scope: ChangeScope.BlockDefault})
    const value = await relatedValueChild('p')
    await repo.tx(tx => tx.update(value!.id, {content: '[[Named target]]'}),
      {scope: ChangeScope.BlockDefault})
    expect((await relatedValueChild('p'))?.reference_target_id).toBe('named-target')
    expect(await relatedCell('p')).toBe('named-target')
    expect((await relatedValueChild('p'))?.content).toBe('[[Named target]]')
    await repo.tx(tx => tx.setProperty('p', relatedSchema, 'named-target'),
      {scope: ChangeScope.BlockDefault})
    expect((await relatedValueChild('p'))?.content).toBe('[[Named target]]')

    await repo.tx(tx => tx.setProperty('p', relatedSchema, 'target-after'),
      {scope: ChangeScope.BlockDefault})
    expect(await relatedCell('p')).toBe('target-after')
    expect((await relatedValueChild('p'))?.id).toBe(value!.id)
  })

  it('projects mixed refList forms and retains the named member when the list changes', async () => {
    const repo = await setupWithRef()
    const listSchema = defineProperty('related-list', {codec: codecs.refList(), defaultValue: [], changeScope: ChangeScope.BlockDefault})
    registerDefinition(repo, 'test-list-definition', 'field-related-list', listSchema)
    await createBlock(repo, 'p')
    await createBlock(repo, 'named-target')
    await repo.tx(tx => tx.setProperty('named-target', aliasesProp, ['Named target']), {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', listSchema, ['named-target', 'other-target']), {scope: ChangeScope.BlockDefault})
    const field = (await childrenRows('p')).find(row => row.reference_target_id === 'field-related-list')!
    const named = (await childrenRows(field.id))[0]!
    await repo.tx(async tx => {
      await tx.update(named.id, {content: '[[Named target]]'})
      await tx.create({id: 'member-note', workspaceId: WS, parentId: named.id, orderKey: 'a0', content: 'member annotation'})
    }, {scope: ChangeScope.BlockDefault})
    expect((await bagOf('p'))[listSchema.name]).toEqual(['named-target', 'other-target'])
    await repo.tx(tx => tx.setProperty('p', listSchema, ['named-target', 'added-target']), {scope: ChangeScope.BlockDefault})
    expect((await bagOf('p'))[listSchema.name]).toEqual(['named-target', 'added-target'])
    expect(await repo.load(named.id)).toMatchObject({deleted: false, content: '[[Named target]]'})
    expect(await repo.load('member-note')).toMatchObject({deleted: false, parentId: named.id})
  })

  it('a merge-losing ref value keeps its stamp (no unsound stamp-clear) — #19', async () => {
    // #19: the old merge relocated a divergent losing value to ORDINARY
    // content and had to null a definition-shaped `reference_target_id` so it
    // wouldn't project as a field row of `into`. That clear was unsound (the
    // column is content-derived + device-local: it evaporates on the next
    // edit and never syncs). Union-with-dedupe nests the loser under `into`'s
    // winning value — property-subtree interior, §9-exempt — so NO clear is
    // needed and the stamp stays correct.
    const repo = await setupWithRef()
    await seedDefinitionBlock(repo) // makes STATUS_FIELD_ID resolve as a definition
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    // Both have `related`; `from`'s value points at the Status DEFINITION —
    // the exact shape that would misclassify if relocated to ordinary content.
    await repo.tx(tx => tx.setProperty('into', relatedSchema, 'target-into'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('from', relatedSchema, STATUS_FIELD_ID),
      {scope: ChangeScope.BlockDefault})
    const fromRelated = (await childrenRows('from')).find(
      r => r.deleted === 0 && r.reference_target_id === RELATED_FIELD_ID,
    )
    const [fromValue] = (await childrenRows(fromRelated!.id)).filter(v => v.deleted === 0)
    expect(fromValue!.reference_target_id).toBe(STATUS_FIELD_ID)

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // The losing value survives with its stamp INTACT (old code would null it)…
    const survivor = await sharedDb.db.get<{deleted: number; reference_target_id: string | null}>(
      'SELECT deleted, reference_target_id FROM blocks WHERE id = ?', [fromValue!.id],
    )
    expect(survivor.deleted).toBe(0)
    expect(survivor.reference_target_id).toBe(STATUS_FIELD_ID)
    // …and it did NOT project as a Status field row of `into` (no clobber).
    const intoStatus = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', ['into'],
    )
    expect((JSON.parse(intoStatus.properties_json) as Record<string, unknown>)[statusSchema.name])
      .toBeUndefined()
    expect((JSON.parse(intoStatus.properties_json) as Record<string, unknown>)[relatedSchema.name])
      .toBe('target-into')
  })

  it('raw cell writes materialize field/value children; key removal soft-deletes them', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')

    await repo.tx(tx => tx.update('p', {properties: {[statusSchema.name]: 'imported'}}),
      {scope: ChangeScope.BlockDefault})
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    const values = (await childrenRows(fields[0]!.id)).filter(v => v.deleted === 0)
    expect(values.map(v => v.content)).toEqual(['imported'])

    await repo.tx(tx => tx.update('p', {properties: {}}),
      {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('leaves pre-existing unknown cell keys alone during unrelated writes', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await sharedDb.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({'no-such-schema': 42}), 'p'],
    ))
    await repo.tx(tx => tx.update('p', {content: 'edited'}), {scope: ChangeScope.BlockDefault})

    expect(await childrenRows('p')).toEqual([])
    const row = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?', ['p'],
    )
    expect(JSON.parse(row.properties_json)).toEqual({'no-such-schema': 42})
  })
})

describe('childrenOf visible-children exclusion (§9)', () => {
  const setupFlipped = async (): Promise<Repo> => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'content-child', workspaceId: WS, parentId: 'p', orderKey: 'm', content: 'note',
      })
    }, {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    return repo
  }

  it('excludes them in an UN-flipped workspace too, matching the SQL view', async () => {
    // `tx.childrenOf(..., propertyChildren)` is the in-transaction twin of
    // VISIBLE_CHILDREN_SQL and must answer the same question. The backfill
    // mints field rows before the flip; while this was gated and the SQL was
    // not, the two disagreed — and `agent-runtime`'s delete path uses THIS one
    // to decide what is foreign content to rescue, so a hidden field row got
    // reparented onto the wrong owner.
    await seedWorkspace('cell')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'content-child', workspaceId: WS, parentId: 'p', orderKey: 'm', content: 'note',
      })
      // Built by hand: the dual-write processors are dormant pre-flip, which
      // is exactly why only the backfill produces this shape.
      await tx.create({
        id: 'field', workspaceId: WS, parentId: 'p', orderKey: 'a',
        content: propertyFieldContent(STATUS_FIELD_ID), referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const visible = await tx.childrenOf('p', undefined, {propertyChildren: 'none'})
      expect(visible.map(c => c.id)).toEqual(['content-child'])
      expect(await tx.childrenOf('p')).toHaveLength(2)
    }, {scope: ChangeScope.BlockDefault})
  })

  it('default excludes recognized field rows; machinery opts in', async () => {
    const repo = await setupFlipped()
    await repo.tx(async tx => {
      const visible = await tx.childrenOf('p', undefined, {propertyChildren: 'none'})
      expect(visible.map(c => c.id)).toEqual(['content-child'])
      const all = await tx.childrenOf('p')
      expect(all).toHaveLength(2)
    }, {scope: ChangeScope.BlockDefault})
  })

  it('inside a property subtree nothing is filtered — a ref-typed value pointing at a definition stays visible', async () => {
    const repo = await setupFlipped()
    const [field] = await liveFieldRows('p')
    // Replace the value child's content with a reference to the DEFINITION
    // block id — its column stamps to a definition id, exactly the §9
    // parent-guard case (block-type:properties-style values).
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.update(value!.id, {content: `((${STATUS_FIELD_ID}))`}),
      {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const values = await tx.childrenOf(field!.id)
      expect(values.map(v => v.id)).toEqual([value!.id])
    }, {scope: ChangeScope.BlockDefault})
  })

  // Flat §9 recognition is content-intrinsic and MOVE-PROOF: classification
  // never reads ancestors, so no per-tx ancestry memo exists to go stale.
  // An UNMARKED `((fieldId))` child is never machinery — before or after a
  // move into a property subtree — while a MARKED child filters at any
  // depth, including under a field row (it is that row's own nested field
  // row).
  it('recognition is move-proof: unmarked stays visible and marked stays filtered across a same-tx move', async () => {
    const repo = await setupFlipped()
    const [field] = await liveFieldRows('p')
    await repo.tx(async tx => {
      await tx.create({id: 'x', workspaceId: WS, parentId: null, orderKey: 'z', content: 'x'})
      await tx.create({
        id: 'x-kid', workspaceId: WS, parentId: 'x', orderKey: 'a',
        content: `((${STATUS_FIELD_ID}))`,
      })
      await tx.create({
        id: 'x-field', workspaceId: WS, parentId: 'x', orderKey: 'b',
        content: `::((${STATUS_FIELD_ID}))`,
      })
    }, {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const before = await tx.childrenOf('x', undefined, {propertyChildren: 'none'})
      expect(before.map(c => c.id)).toEqual(['x-kid'])

      await tx.move('x', {parentId: field!.id, orderKey: 'zz'})

      const after = await tx.childrenOf('x', undefined, {propertyChildren: 'none'})
      expect(after.map(c => c.id)).toEqual(['x-kid'])
    }, {scope: ChangeScope.BlockDefault})
  })

  it('un-flipped workspaces filter nothing even with a stamped column', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'p')
    // Hand-author the field-row SHAPE while un-flipped: a plain reference
    // row with a definition-shaped target must stay an ordinary visible
    // child ("machinery lands dormant" — §9 recognition is flip-gated).
    await repo.tx(async tx => {
      await tx.create({
        id: 'ref-child', workspaceId: WS, parentId: 'p', orderKey: 'a',
        content: '[[status]]', referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      // Ask for the visible view explicitly — recognition is flip-gated, so an
      // un-flipped workspace must return the field-row-shaped child UNFILTERED
      // even under propertyChildren. (Without the option this asserts
      // nothing about the flip gate — childrenOf short-circuits before it.)
      const visible = await tx.childrenOf('p', undefined, {propertyChildren: 'none'})
      expect(visible.map(c => c.id)).toEqual(['ref-child'])
    }, {scope: ChangeScope.BlockDefault})
  })
})

describe('merge integration (§9, slice B3)', () => {
  it('adopts a source field row for a property `into` lacks (moved, not recreated)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-status'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('into')).toBe('from-status')
    // `into` lacked `status`, so `from`'s field row is MOVED over intact and
    // becomes `into`'s — not tombstoned-and-recreated (#23: property children
    // always transfer to `into`, never delete-and-rebuild).
    const intoFields = await liveFieldRows('into')
    expect(intoFields.map(f => f.id)).toEqual([fromField!.id])
    const fromFieldRow = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', [fromField!.id],
    )
    expect(fromFieldRow.deleted).toBe(0)
    // Nothing stranded live under the `from` tombstone.
    const strandedLive = await sharedDb.db.getAll<{id: string}>(
      `SELECT b.id FROM blocks b JOIN blocks p ON p.id = b.parent_id
        WHERE p.deleted = 1 AND b.deleted = 0 AND b.workspace_id = ?`,
      [WS],
    )
    expect(strandedLive).toEqual([])
  })

  it('a custom mergeProperties dropping a source-only key does not reap its rows', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-only'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      // Strategy keeps ONLY into's bag → drops from's `status` from the bag.
      await mergeBlocksInTx(tx, {into: into!, from: from!, mergeProperties: intoProps => intoProps})
    }, {scope: ChangeScope.BlockDefault})

    // Child-backed properties are owned by their ROWS (§5's one-direction
    // rule), so editing the merged BAG is not a way to delete one: the row
    // moves over intact and PROJECT re-derives the cell from it. A strategy
    // that means to drop a property has to remove the rows itself, knowing
    // what is nested under them (#728).
    expect((await liveFieldRows('into')).map(f => f.id)).toEqual([fromField!.id])
    expect(await cellValue('into')).toBe('from-only')
  })

  it('preserves user-authored descendants of the source value child', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-status'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')
    const [fromValue] = (await childrenRows(fromField!.id)).filter(v => v.deleted === 0)
    await repo.tx(async tx => {
      await tx.create({
        id: 'comment', workspaceId: WS, parentId: fromValue!.id, orderKey: 'a',
        content: 'a comment on the value',
      })
    }, {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // The comment survives, still attached to the value it was authored on
    // (which now lives under `into` via the adopted field row) — more faithful
    // than flattening it directly under `into`.
    const comment = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['comment'],
    )
    expect(comment.deleted).toBe(0)
    expect(comment.parent_id).toBe(fromValue!.id)
  })

  it('a divergent value from BOTH sides survives as a peer sibling, cell target-wins (#23)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'into-status'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-status'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')
    const [fromValue] = (await childrenRows(fromField!.id)).filter(v => v.deleted === 0)
    const [intoField] = await liveFieldRows('into')

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // Cell keeps `into`'s value (projection reads the first sibling), one field row…
    expect(await cellValue('into')).toBe('into-status')
    expect((await liveFieldRows('into')).map(f => f.id)).toEqual([intoField!.id])
    // …and `from`'s divergent value survives as a PEER value child under the
    // same field row — a set of values, not a winner with the loser nested
    // under it, not litter in the outline, not silently dropped.
    const survivor = await sharedDb.db.get<{deleted: number; parent_id: string; content: string}>(
      'SELECT deleted, parent_id, content FROM blocks WHERE id = ?', [fromValue!.id],
    )
    expect(survivor.deleted).toBe(0)
    expect(survivor.content).toBe('from-status')
    expect(survivor.parent_id).toBe(intoField!.id)
    // Both values live directly under the field row (siblings).
    const siblings = (await childrenRows(intoField!.id)).filter(v => v.deleted === 0)
    expect(siblings.map(v => v.content).sort()).toEqual(['from-status', 'into-status'])
  })

  it("a source's ordinary block-ref child is not mistaken for the survivor's field row once re-homed", async () => {
    // The sibling case to the ordinary-child-of-a-value-row case below, and
    // the half the fold's visible-child SET exists for. `from`'s ordinary
    // `((STATUS))` child is re-homed under `into` BEFORE the field-row scan runs, so unless the set
    // grows to include it the scan sees a child of `into` carrying a
    // definition-shaped `reference_target_id` and registers it as `into`'s
    // field row for Status — after which `from`'s genuine field row collapses
    // into that unrelated block and is tombstoned.
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-status'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')
    await repo.tx(async tx => {
      await tx.create({
        id: 'plain-ref', workspaceId: WS, parentId: 'from', orderKey: keyAtStart(),
        content: `((${STATUS_FIELD_ID}))`, referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // The genuine field row moved across intact, and the ordinary child took
    // nothing under it.
    const fromFieldRow = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', [fromField!.id],
    )
    expect(fromFieldRow.deleted).toBe(0)
    expect(fromFieldRow.parent_id).toBe('into')
    expect((await childrenRows('plain-ref')).filter(c => c.deleted === 0)).toEqual([])
    expect(await cellValue('into')).toBe('from-status')
  })

  it('an ordinary `((definitionId))` child of a value-row `into` is not mistaken for its field row (PR #386 review)', async () => {
    // `into` here is itself a property VALUE row — `owner`'s Status value —
    // which has its OWN ordinary child that happens to be a block-ref to the
    // Status definition. That child is ordinary content because it is
    // UNMARKED, not because of where it sits: under flat §9 recognition a
    // value row hosts its own field rows like any other block, and only the
    // `::` bit separates them. Its `reference_target_id` alone is
    // indistinguishable from a real field row's, so the answer has to come
    // from the visible-children exclusion (`propertyChildren`) — which
    // is exactly what `intoFieldByFieldId` must do.
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'owner')
    await repo.tx(tx => tx.setProperty('owner', statusSchema, 'owner-status'),
      {scope: ChangeScope.BlockDefault})
    const [ownerField] = await liveFieldRows('owner')
    const [ownerValue] = (await childrenRows(ownerField!.id)).filter(v => v.deleted === 0)

    await repo.tx(async tx => {
      await tx.create({
        id: 'ordinary-ref-child', workspaceId: WS, parentId: ownerValue!.id, orderKey: keyAtStart(),
        content: `((${STATUS_FIELD_ID}))`, referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-status'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')
    const [fromValue] = (await childrenRows(fromField!.id)).filter(v => v.deleted === 0)

    await repo.tx(async tx => {
      const into = await tx.get(ownerValue!.id)
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // The ordinary child was NOT treated as `into`'s field row: no value or
    // comment got collapsed under it, and it is otherwise untouched.
    const ordinaryChild = await sharedDb.db.get<{deleted: number; parent_id: string; content: string}>(
      'SELECT deleted, parent_id, content FROM blocks WHERE id = ?', ['ordinary-ref-child'],
    )
    expect(ordinaryChild.deleted).toBe(0)
    expect(ordinaryChild.parent_id).toBe(ownerValue!.id)
    expect(ordinaryChild.content).toBe(`((${STATUS_FIELD_ID}))`)
    expect((await childrenRows('ordinary-ref-child')).filter(c => c.deleted === 0)).toEqual([])

    // `from`'s GENUINE field row was adopted intact under the value row
    // (the "`into` lacks this field" branch) — NOT tombstoned-and-collapsed
    // into the ordinary child.
    const fromFieldRow = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', [fromField!.id],
    )
    expect(fromFieldRow.deleted).toBe(0)
    expect(fromFieldRow.parent_id).toBe(ownerValue!.id)

    // Its value child stayed put under the (adopted) field row — not
    // relocated under the ordinary child.
    const fromValueRow = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', [fromValue!.id],
    )
    expect(fromValueRow.deleted).toBe(0)
    expect(fromValueRow.parent_id).toBe(fromField!.id)
  })
})

describe('merge never reaps a source field row (#728)', () => {
  const COUNT_FIELD_ID = 'field-count-children'
  const countSchema = defineProperty<number>('count', {
    codec: codecs.number,
    defaultValue: 0,
    changeScope: ChangeScope.BlockDefault,
  })

  /** `setup()` plus a NUMBER property. The state this suite is about — cell
   *  key unset, rows still live — needs a codec that can REJECT a value
   *  child's text, which `codecs.string` never does. */
  const setupWithCount = (): Repo => {
    const repo = setup()
    registerDefinition(repo, 'test-count-definition', COUNT_FIELD_ID, countSchema)
    return repo
  }

  const countFieldRows = liveFieldRowsFor(COUNT_FIELD_ID)

  const rowOf = async (id: string) => sharedDb.db.get<{
    deleted: number; parent_id: string; content: string
  }>('SELECT deleted, parent_id, content FROM blocks WHERE id = ?', [id])

  /** Root of `id`'s LIVE ancestry, or null if `id` or any ancestor is
   *  tombstoned — the difference between "not deleted" and "reachable", which
   *  is what a merge left under a source tombstone gets wrong. */
  const liveRootOf = async (id: string): Promise<string | null> => {
    let cursor: string | null = id
    while (cursor !== null) {
      const row: {parent_id: string | null; deleted: number} = await sharedDb.db.get(
        'SELECT parent_id, deleted FROM blocks WHERE id = ?', [cursor],
      )
      if (row.deleted === 1) return null
      if (row.parent_id === null) return cursor
      cursor = row.parent_id
    }
    return null
  }

  /** `from` holds a field row whose value no longer decodes, so PROJECT has
   *  unset the cell key while keeping the rows visible/fixable (§9) — plus a
   *  user-authored note under the value. Returns the three row ids. */
  const seedKeylessFieldRow = async (
    repo: Repo, owner: string,
  ): Promise<{fieldId: string; valueId: string; noteId: string}> => {
    await repo.tx(tx => tx.setProperty(owner, countSchema, 42),
      {scope: ChangeScope.BlockDefault})
    const [field] = await countFieldRows(owner)
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.mutate.setContent({id: value!.id, content: 'about forty-two'})
    const noteId = `note-${owner}`
    await repo.tx(async tx => {
      await tx.create({
        id: noteId, workspaceId: WS, parentId: value!.id, orderKey: 'a',
        content: 'measured on the old scale',
      })
    }, {scope: ChangeScope.BlockDefault})

    // Preconditions, asserted rather than assumed: an un-flipped workspace or
    // a still-parsing value would never reach the branch under test.
    expect(Object.hasOwn(await bagOf(owner), countSchema.name)).toBe(false)
    expect((await countFieldRows(owner)).map(r => r.id)).toEqual([field!.id])
    return {fieldId: field!.id, valueId: value!.id, noteId}
  }

  it('moves the row, its unparseable value and the user note onto the survivor', async () => {
    await seedWorkspace('children')
    const repo = setupWithCount()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    const {fieldId, valueId, noteId} = await seedKeylessFieldRow(repo, 'from')

    await repo.mutate.merge({intoId: 'into', fromId: 'from'})

    expect(await rowOf(fieldId)).toMatchObject({deleted: 0, parent_id: 'into'})
    expect(await rowOf(valueId)).toMatchObject({
      deleted: 0, parent_id: fieldId, content: 'about forty-two',
    })
    expect(await rowOf(noteId)).toMatchObject({deleted: 0, parent_id: valueId})
    expect(await liveRootOf(noteId)).toBe('into')
    // The cell stays unset: the adopted row still has no value that decodes,
    // so PROJECT adds nothing. Moving it is inert for the survivor's bag.
    expect(Object.hasOwn(await bagOf('into'), countSchema.name)).toBe(false)
    // Nothing stranded live under the `from` tombstone.
    expect(await sharedDb.db.getAll(
      `SELECT b.id FROM blocks b JOIN blocks p ON p.id = b.parent_id
        WHERE p.deleted = 1 AND b.deleted = 0 AND b.workspace_id = ?`, [WS],
    )).toEqual([])
  })

  it('undo restores the row under the source, cell still unset', async () => {
    await seedWorkspace('children')
    const repo = setupWithCount()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    const {fieldId, valueId, noteId} = await seedKeylessFieldRow(repo, 'from')
    repo.undoManager.clear()

    await repo.mutate.merge({intoId: 'into', fromId: 'from'})
    expect(await liveRootOf(noteId)).toBe('into')

    expect(await repo.undo()).toBe(true)
    expect(await rowOf('from')).toMatchObject({deleted: 0})
    expect(await rowOf(fieldId)).toMatchObject({deleted: 0, parent_id: 'from'})
    expect(await rowOf(valueId)).toMatchObject({deleted: 0, parent_id: fieldId, content: 'about forty-two'})
    expect(await rowOf(noteId)).toMatchObject({deleted: 0, parent_id: valueId})
    expect(await liveRootOf(noteId)).toBe('from')
    expect(Object.hasOwn(await bagOf('from'), countSchema.name)).toBe(false)

    expect(await repo.redo()).toBe(true)
    expect(await liveRootOf(noteId)).toBe('into')
  })

  it.each([
    ['keyless source first', ['a', 'b']],
    ['keyless source second', ['b', 'a']],
  ] as const)('survives either fold order — %s', async (_label, order) => {
    await seedWorkspace('children')
    const repo = setupWithCount()
    await createBlock(repo, 'into')
    await createBlock(repo, 'a')
    await createBlock(repo, 'b')
    const {valueId, noteId} = await seedKeylessFieldRow(repo, 'a')
    // `b` holds the same property with a value that DOES decode, so one source
    // supplies the survivor's field row and the other has to fold into it.
    await repo.tx(tx => tx.setProperty('b', countSchema, 7),
      {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const froms = await Promise.all(order.map(id => tx.get(id)))
      await foldBlocksInTx(tx, {into: into!, froms: froms.map(f => f!)})
    }, {scope: ChangeScope.BlockDefault})

    // `foldBlocksInTx` folds in whatever order its caller supplies — for the
    // alias-collision flow, its own claimant order, which the user never chose
    // — so the outcome must not depend on it. Only the keyless-source-FIRST arm
    // exercises the adopt branch; folding it second routes through
    // `collapseDuplicateFieldRow`, which never reaped — that arm is the control
    // the first is compared against. Which value TEXT wins is still
    // order-dependent, via MATERIALIZE's cell-wins overwrite of the primary
    // value child; that is a `setProperty` rule reachable with no merge at all,
    // so it is deliberately not asserted here.
    expect(await liveRootOf(valueId)).toBe('into')
    expect(await liveRootOf(noteId)).toBe('into')
    expect((await bagOf('into'))[countSchema.name]).toBe(7)
  })
})

describe('pre-backfill window: merging into a cell-only target (§5, #389 item 9)', () => {
  /** The flip is an operator UPDATE of the workspace row; between it and the
   *  backfill reaching a block, that block has a full cell and zero field
   *  rows. Same shape as any row that arrives by sync after the flip. */
  const flipToChildren = async (): Promise<void> => {
    await sharedDb.db.execute(
      'UPDATE workspaces SET properties_migration = ? WHERE id = ?', ['children', WS],
    )
  }

  it('keeps the target-wins value when `into` is cell-only and `from` is child-backed', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'into')
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'target-value'),
      {scope: ChangeScope.BlockDefault})
    // The precondition the whole case rests on: a cell with nothing behind it.
    expect(await cellValue('into')).toBe('target-value')
    expect(await liveFieldRows('into')).toEqual([])

    await flipToChildren()

    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'source-value'),
      {scope: ChangeScope.BlockDefault})
    expect((await liveFieldRows('from')).length).toBe(1)

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // `mergeProperties` rule 4 is target-wins, and a merge must not invert it
    // just because the target's value had not been materialized yet.
    expect(await cellValue('into')).toBe('target-value')
    // …and the source's divergent value is kept as a peer, not dropped —
    // §9 union-with-dedupe, identical to merging two child-backed blocks.
    const [intoField] = await liveFieldRows('into')
    const values = (await childrenRows(intoField!.id)).filter(v => v.deleted === 0)
    expect(values.map(v => v.content)).toEqual(['target-value', 'source-value'])
  })

  it('control: the same merge with `into` already child-backed', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'target-value'),
      {scope: ChangeScope.BlockDefault})
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'source-value'),
      {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // The shape the pre-backfill case above must reproduce exactly.
    expect(await cellValue('into')).toBe('target-value')
    const [intoField] = await liveFieldRows('into')
    const values = (await childrenRows(intoField!.id)).filter(v => v.deleted === 0)
    expect(values.map(v => v.content)).toEqual(['target-value', 'source-value'])
  })
})

describe('the catch-up runs UN-flipped too, and must (km-g5ev)', () => {
  /** Builds `from`'s field row the way a user would. `::((fieldId))` is
   *  recognized from CONTENT, so the derive pass stamps a hand-written row like
   *  a generated one — which is what lets an un-flipped block carry one at all.
   *  (Not the only route: the catch-up under test mints them un-flipped too,
   *  once some block already has one.) */
  const handAuthoredFieldRow = async (
    repo: Repo, owner: string, value: string,
  ): Promise<void> => {
    await repo.tx(async tx => {
      await tx.create({
        id: `${owner}-field`, workspaceId: WS, parentId: owner, orderKey: 'a0',
        content: propertyFieldContent(STATUS_FIELD_ID),
      })
      await tx.create({
        id: `${owner}-value`, workspaceId: WS, parentId: `${owner}-field`,
        orderKey: 'a0', content: value,
      })
    }, {scope: ChangeScope.BlockDefault})
  }

  it('keeps the target-wins value reachable through a later flip', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await createBlock(repo, 'into')
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'target-value'),
      {scope: ChangeScope.BlockDefault})
    await createBlock(repo, 'from')
    await handAuthoredFieldRow(repo, 'from', 'source-value')
    // Un-flipped precondition, asserted rather than assumed: the dual-write is
    // flip-gated so `into` is cell-only, and `from`'s row is here because the
    // helper above typed one.
    expect(await liveFieldRows('into')).toEqual([])
    expect((await liveFieldRows('from')).length).toBe(1)

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // Gating the catch-up on the flip is the tempting reading of "no pre-flip
    // machinery", and it LOSES DATA: `from`'s row is adopted instead, so
    // `into`'s only value row is the source's and the projection below
    // publishes it over the target's. Measured, not reasoned.
    const [intoField] = await liveFieldRows('into')
    const values = (await childrenRows(intoField!.id)).filter(v => v.deleted === 0)
    expect(values.map(v => v.content)).toEqual(['target-value', 'source-value'])

    // The stake, played out: the projection is dormant until the flip, so the
    // first touch of this field row afterwards is what publishes its first
    // value into the cell. Target-wins has to still hold there.
    await sharedDb.db.execute(
      'UPDATE workspaces SET properties_migration = ? WHERE id = ?', ['children', WS],
    )
    await repo.tx(tx => tx.update(values[1]!.id, {content: 'source-value-edited'}),
      {scope: ChangeScope.BlockDefault})
    expect(await cellValue('into')).toBe('target-value')
  })
})

describe('duplicate collapse preservation (§9, slice B3)', () => {
  it('keeps a divergent losing value as a sibling (with its comments) instead of deleting', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    // Two concurrent-dual-write-shaped field rows for the same schema, with
    // DIVERGENT values, one carrying a user comment — the §5 duplicate case.
    await repo.tx(async tx => {
      await tx.create({
        id: 'field-a', workspaceId: WS, parentId: 'p', orderKey: 'a',
        content: `::((${STATUS_FIELD_ID}))`,
      })
      // Real fractional keys — a divergent value now moves to a SIBLING slot
      // computed against the survivor's last value key, so that key must be a
      // valid fractional-index (a bare 'a' is not).
      await tx.create({
        id: 'value-a', workspaceId: WS, parentId: 'field-a', orderKey: keyAtStart(), content: 'alpha',
      })
      await tx.create({
        id: 'field-b', workspaceId: WS, parentId: 'p', orderKey: 'b',
        content: `::((${STATUS_FIELD_ID}))`,
      })
      await tx.create({
        id: 'value-b', workspaceId: WS, parentId: 'field-b', orderKey: keyAtStart(), content: 'beta',
      })
      await tx.create({
        id: 'comment-b', workspaceId: WS, parentId: 'value-b', orderKey: keyAtStart(),
        content: 'note on beta',
      })
    }, {scope: ChangeScope.BlockDefault})

    // The write dedups the field rows at 'p'.
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'gamma'),
      {scope: ChangeScope.BlockDefault})

    // Survivor (order_key,id) = field-a; field-b subtree-deleted…
    expect((await liveFieldRows('p')).map(f => f.id)).toEqual(['field-a'])
    const fieldB = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', ['field-b'],
    )
    expect(fieldB.deleted).toBe(1)
    // …but the DIVERGENT losing value survives as a PEER sibling value under
    // the surviving field row, with its comment thread intact beneath it.
    const valueB = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['value-b'],
    )
    expect(valueB.deleted).toBe(0)
    expect(valueB.parent_id).toBe('field-a')
    const commentB = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['comment-b'],
    )
    expect(commentB.deleted).toBe(0)
    expect(commentB.parent_id).toBe('value-b')
  })

  it('a non-equal setProperty after a merge keeps the divergent peer (eager dual-write parity with materialize, #386 ultra-review)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'into-status'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'from-status'),
      {scope: ChangeScope.BlockDefault})
    const [fromField] = await liveFieldRows('from')
    const [fromValue] = (await childrenRows(fromField!.id)).filter(v => v.deleted === 0)
    const [intoField] = await liveFieldRows('into')

    // Merge leaves ONE field row under `into` holding two divergent peer value
    // children ('into-status' primary, 'from-status' peer) — the surfaced-conflict
    // steady state (#23, above).
    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!})
    }, {scope: ChangeScope.BlockDefault})

    // A later, NON-equal setProperty routes through the eager dual-write
    // (writePropertyValueChild). It must fold only EXACT duplicates of the new
    // value — like the deferred materialize processor — and PRESERVE the
    // divergent peer, not silently destroy it. A raw tx.update({properties})
    // on the same state keeps the peer (it reconciles via materialize), so the
    // two "set a property" entry points must agree.
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'archived'),
      {scope: ChangeScope.BlockDefault})

    // The divergent peer ('from-status' ≠ the new value 'archived') survives.
    const survivor = await sharedDb.db.get<{deleted: number; parent_id: string; content: string}>(
      'SELECT deleted, parent_id, content FROM blocks WHERE id = ?', [fromValue!.id],
    )
    expect(survivor.deleted).toBe(0)
    expect(survivor.content).toBe('from-status')
    expect(survivor.parent_id).toBe(intoField!.id)
    // The primary now holds the new value; both live as siblings under the row.
    const siblings = (await childrenRows(intoField!.id)).filter(v => v.deleted === 0)
    expect(siblings.map(v => v.content).sort()).toEqual(['archived', 'from-status'])
  })
})

describe('a scalar write rewrites the value the cell reads', () => {
  const COUNT_FIELD_ID = 'field-count-write-target'
  const countSchema = defineProperty<number>('count', {
    codec: codecs.number,
    defaultValue: 0,
    changeScope: ChangeScope.BlockDefault,
  })
  const countFieldRows = liveFieldRowsFor(COUNT_FIELD_ID)
  const contentOf = async (id: string): Promise<string> =>
    (await sharedDb.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])).content

  const setupCount = async (): Promise<{repo: Repo; fieldId: string; valueId: string}> => {
    await seedWorkspace('children')
    const repo = setup()
    registerDefinition(repo, 'test-count-definition', COUNT_FIELD_ID, countSchema)
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', countSchema, 5), {scope: ChangeScope.BlockDefault})
    const [field] = await countFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    return {repo, fieldId: field!.id, valueId: value!.id}
  }

  it('clears the populated optional number once and preserves a divergent peer', async () => {
    await seedWorkspace('children')
    const repo = setup()
    const schema = defineProperty('count', {
      codec: codecs.optionalNumber, defaultValue: undefined, changeScope: ChangeScope.BlockDefault,
    })
    registerDefinition(repo, 'optional-count', COUNT_FIELD_ID, schema)
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', schema, 5), {scope: ChangeScope.BlockDefault})
    const [field] = await countFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(async tx => {
      await tx.create({id: 'blank', workspaceId: WS, parentId: field!.id, orderKey: 'Zz', content: ''})
      await tx.create({id: 'peer', workspaceId: WS, parentId: field!.id, orderKey: 'z', content: '9'})
    }, {scope: ChangeScope.BlockDefault})
    expect(await bagOf('p')).toMatchObject({count: 5})
    await repo.tx(tx => tx.setProperty('p', schema, undefined), {scope: ChangeScope.BlockDefault})
    expect(await contentOf(value!.id)).toBe('')
    expect(await contentOf('peer')).toBe('9')
    expect(await bagOf('p')).toMatchObject({count: 9})
  })

  it('leaves a block ahead of the value alone', async () => {
    const {repo, fieldId, valueId} = await setupCount()
    // An ordinary block first among the values: it does not decode, so the
    // cell still reads the 5 behind it.
    await repo.tx(tx => tx.create({id: 'notes', workspaceId: WS, parentId: fieldId, orderKey: 'Zz', content: 'meeting notes'}),
      {scope: ChangeScope.BlockDefault})
    expect(await bagOf('p')).toMatchObject({count: 5})

    await repo.tx(tx => tx.setProperty('p', countSchema, 7), {scope: ChangeScope.BlockDefault})

    expect(await contentOf('notes')).toBe('meeting notes')
    expect(await contentOf(valueId)).toBe('7')
    expect(await bagOf('p')).toMatchObject({count: 7})
  })

  it('adds a value rather than overwrite one of two rows that do not decode', async () => {
    const {repo, fieldId, valueId} = await setupCount()
    await repo.mutate.setContent({id: valueId, content: 'about five'})
    await repo.tx(tx => tx.create({id: 'notes', workspaceId: WS, parentId: fieldId, orderKey: 'Zz', content: 'meeting notes'}),
      {scope: ChangeScope.BlockDefault})

    await repo.tx(tx => tx.setProperty('p', countSchema, 7), {scope: ChangeScope.BlockDefault})

    expect(await contentOf('notes')).toBe('meeting notes')
    expect(await contentOf(valueId)).toBe('about five')
    expect(await bagOf('p')).toMatchObject({count: 7})
  })

  describe('a write whose content does not decode (a cleared ref)', () => {
    const REF_FIELD_ID = 'field-ref-write-target'
    const refSchema = defineProperty<string>('related', {
      codec: codecs.ref(),
      defaultValue: '',
      changeScope: ChangeScope.BlockDefault,
    })
    const refFieldRows = liveFieldRowsFor(REF_FIELD_ID)

    const setupRef = async (): Promise<{repo: Repo; fieldId: string; valueId: string}> => {
      await seedWorkspace('children')
      const repo = setup()
      registerDefinition(repo, 'test-ref-definition', REF_FIELD_ID, refSchema)
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', refSchema, 'target-a'), {scope: ChangeScope.BlockDefault})
      const [field] = await refFieldRows('p')
      const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
      return {repo, fieldId: field!.id, valueId: value!.id}
    }

    it('keeps a divergent peer: both passes of the write land on the same row', async () => {
      const {repo, fieldId, valueId} = await setupRef()
      await repo.tx(tx => tx.create({id: 'peer', workspaceId: WS, parentId: fieldId, orderKey: 'z', content: '((target-b))'}),
        {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.setProperty('p', refSchema, ''), {scope: ChangeScope.BlockDefault})

      expect(await contentOf(valueId)).toBe('')
      expect(await contentOf('peer')).toBe('((target-b))')
    })

    it('leaves a block ahead of the value alone', async () => {
      const {repo, fieldId, valueId} = await setupRef()
      await repo.tx(tx => tx.create({id: 'notes', workspaceId: WS, parentId: fieldId, orderKey: 'Zz', content: 'meeting notes'}),
        {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.setProperty('p', refSchema, ''), {scope: ChangeScope.BlockDefault})

      expect(await contentOf('notes')).toBe('meeting notes')
      expect(await contentOf(valueId)).toBe('')
    })
  })

  it('repairs in place a value that no longer decodes', async () => {
    const {repo, fieldId, valueId} = await setupCount()
    await repo.mutate.setContent({id: valueId, content: 'about five'})

    await repo.tx(tx => tx.setProperty('p', countSchema, 7), {scope: ChangeScope.BlockDefault})

    expect(await contentOf(valueId)).toBe('7')
    expect((await childrenRows(fieldId)).filter(v => v.deleted === 0).map(v => v.id)).toEqual([valueId])
  })
})

describe('movement gestures anchor on the visible sibling list (§9/§10)', () => {
  /** `p` → hidden field row → value child, plus two ordinary content
   *  children, so every gesture has both a visible and a hidden neighbour. */
  const setupMovable = async (): Promise<{
    repo: Repo; fieldRowId: string; valueRowId: string
  }> => {
    await seedWorkspace('children')
    const repo = setup()
    // Real fractional-index keys throughout: these tests exercise the
    // order-key arithmetic, which validates its inputs.
    await repo.tx(async tx => {
      await tx.create({id: 'p', workspaceId: WS, parentId: null, orderKey: 'a1', content: 'p'})
    }, {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    // Content children created AFTER the property so the field row (keyAtStart)
    // sits physically first — the hidden-neighbour case.
    await repo.tx(async tx => {
      await tx.create({id: 'c1', workspaceId: WS, parentId: 'p', orderKey: 'a1', content: 'c1'})
      await tx.create({id: 'c2', workspaceId: WS, parentId: 'p', orderKey: 'a2', content: 'c2'})
    }, {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    return {repo, fieldRowId: field!.id, valueRowId: value!.id}
  }

  const parentOf = async (id: string): Promise<string | null> =>
    (await sharedDb.db.get<{parent_id: string | null}>(
      'SELECT parent_id FROM blocks WHERE id = ?', [id],
    )).parent_id

  // The anchor for outdenting a VALUE row is its parent field row, which the
  // caller cannot see — so the gesture has no target and must do nothing.
  // Acting on the raw sibling list instead hoists the value out of the
  // property and the next projection drops the key: silent property loss from
  // a Shift+Tab the user aimed at ordinary content.
  it('outdenting a property value row is a clean no-op — the property survives', async () => {
    const {repo, fieldRowId, valueRowId} = await setupMovable()

    const moved = await repo.mutate.outdent({id: valueRowId})

    expect(moved).toBe(false)
    expect(await parentOf(valueRowId)).toBe(fieldRowId)
    expect(await cellValue('p')).toBe('done')
  })

  // Same subject, the other gesture: with the field row hidden from `p`'s
  // visible children, the "parent has no neighbouring sibling" edge used to
  // index `parentSiblings[-1 + 1]` and adopt the FIRST visible child as the
  // new parent — dropping the value under an unrelated block.
  it('moving a property value row down at the edge does not relocate it under a content sibling', async () => {
    const {repo, fieldRowId, valueRowId} = await setupMovable()

    const moved = await repo.mutate.moveVertical({
      id: valueRowId, direction: 1, scopeRootId: 'p',
    })

    expect(moved).toBe(false)
    expect(await parentOf(valueRowId)).toBe(fieldRowId)
    expect(await cellValue('p')).toBe('done')
  })

  // The positive half of the rule: a hidden row must not absorb a gesture
  // either. `c2` moves up past the field row's physical slot in ONE step and
  // lands above `c1` — where it physically sits relative to the hidden row is
  // unobservable, but a visible gesture may never appear to do nothing.
  it('moving up past a hidden physical neighbour lands above the visible one', async () => {
    const {repo} = await setupMovable()

    expect(await repo.mutate.moveVertical({id: 'c2', direction: -1})).toBe(true)

    await repo.tx(async tx => {
      const visible = await tx.childrenOf('p', undefined, {propertyChildren: 'none'})
      expect(visible.map(c => c.id)).toEqual(['c2', 'c1'])
    }, {scope: ChangeScope.BlockDefault})
  })
})

describe('delete cascade (machinery traversal, §9)', () => {
  it('softDeleteSubtree tombstones hidden field/value rows with the parent', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)

    await repo.mutate.delete({id: 'p'})

    for (const id of ['p', field!.id, value!.id]) {
      const row = await sharedDb.db.get<{deleted: number}>(
        'SELECT deleted FROM blocks WHERE id = ?', [id],
      )
      expect(row.deleted).toBe(1)
    }
  })
})

describe('revival re-materializes property children (#778)', () => {
  /** Delete-then-restore of a block that owns a materialized property. The
   *  subtree delete tombstones the field/value rows; the restore flips only
   *  the owner row and leaves its bag untouched. */
  const deleteAndRestore = async (repo: Repo): Promise<void> => {
    await repo.mutate.delete({id: 'p'})
    expect(await liveFieldRows('p')).toEqual([])
    await repo.mutate.restore({id: 'p'})
  }

  const liveValueContents = async (parentId: string): Promise<string[]> => {
    const out: string[] = []
    for (const field of await liveFieldRows(parentId)) {
      for (const value of await childrenRows(field.id)) {
        if (value.deleted === 0) out.push(value.content)
      }
    }
    return out
  }

  const seedMaterializedProperty = async (): Promise<Repo> => {
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toHaveLength(1)
    return repo
  }

  it('restore rebuilds the field/value rows an unchanged bag would never trigger', async () => {
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()

    await deleteAndRestore(repo)

    // The cell survived the round-trip on its own — that is exactly what made
    // this silent: post-flip the children are the truth, and only they were
    // gone.
    expect(await cellValue('p')).toBe('done')
    expect(await liveFieldRows('p')).toHaveLength(1)
    expect(await liveValueContents('p')).toEqual(['done'])
  })

  it('covers restore paths other than the mutator — the seam is liveness, not core.restore', async () => {
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await repo.mutate.delete({id: 'p'})

    // The shape `targets.ts` / `stateBlocks.ts` / `graphBackfillClaim.ts` use:
    // a raw `tx.restore` with a content patch and no properties patch.
    await repo.tx(tx => tx.restore('p', {content: 'fresh'}),
      {scope: ChangeScope.BlockDefault})

    expect(await liveValueContents('p')).toEqual(['done'])
  })

  it.each([
    ['a patched restore', async (tx: Tx) => {
      await tx.restore('p', {properties: {status: 'changed'}})
    }],
    ['a restore then a bag update in the same tx', async (tx: Tx) => {
      await tx.restore('p')
      await tx.update('p', {properties: {status: 'changed'}})
    }],
    ['a restore then setProperty in the same tx', async (tx: Tx) => {
      await tx.restore('p')
      await tx.setProperty('p', statusSchema, 'changed')
    }],
    ['a restore then setProperties in the same tx', async (tx: Tx) => {
      await tx.restore('p')
      await tx.setProperties('p', {set: [propertyValue(statusSchema, 'changed')]})
    }],
  ])('%s updates the original property rows and reconnects nested content', async (_, revive) => {
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.create({
      id: 'comment', workspaceId: WS, parentId: value!.id, orderKey: 'm', content: 'a note',
    }), {scope: ChangeScope.BlockDefault})
    await repo.mutate.delete({id: 'p'})
    expect(await liveFieldRows('p')).toEqual([])

    await repo.tx(revive, {scope: ChangeScope.BlockDefault})

    expect((await liveFieldRows('p')).map(row => row.id)).toEqual([field!.id])
    const restoredValues = (await childrenRows(field!.id)).filter(row => row.deleted === 0)
    expect(restoredValues.map(row => [row.id, row.content])).toEqual([[value!.id, 'changed']])
    expect(await cellValue('p')).toBe('changed')
    const comment = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['comment'])
    expect(comment).toEqual({deleted: 1, parent_id: value!.id})
  })

  it.each([
    ['a bag update', (tx: Tx) => tx.update('p', {properties: {status: 'changed'}})],
    ['setProperty', (tx: Tx) => tx.setProperty('p', statusSchema, 'changed')],
    ['setProperties', (tx: Tx) =>
      tx.setProperties('p', {set: [propertyValue(statusSchema, 'changed')]})],
  ])('keeps %s made between a restore and a re-delete in one tx', async (_, write) => {
    // The owner ends the tx deleted, so no revival runs for it at commit; the
    // write has to have reached the children by then, or the next restore brings
    // the tombstoned old value back over it.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await repo.mutate.delete({id: 'p'})

    await repo.tx(async tx => {
      await tx.restore('p')
      await write(tx)
      await tx.delete('p')
    }, {scope: ChangeScope.BlockDefault})
    await repo.mutate.restore({id: 'p'})

    expect(await cellValue('p')).toBe('changed')
    expect(await liveValueContents('p')).toEqual(['changed'])
  })

  it.each([
    ['a bag update', (tx: Tx) => tx.update('p', {properties: {status: 'changed'}})],
    ['setProperty', (tx: Tx) => tx.setProperty('p', statusSchema, 'changed')],
  ])('revives a value row\'s own other properties under their own definitions after %s', async (_, write) => {
    // The revival recurses into the rows it restores, so the write's lookups
    // have to answer for names beyond the one being written.
    const LABEL_FIELD_ID = 'field-label-children'
    const labelSchema = defineProperty('label', {
      codec: codecs.string, defaultValue: '', changeScope: ChangeScope.BlockDefault,
    })
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    registerDefinition(repo, 'test-label-definition', LABEL_FIELD_ID, labelSchema)
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.setProperty(value!.id, labelSchema, 'nested'),
      {scope: ChangeScope.BlockDefault})
    await repo.mutate.delete({id: 'p'})

    await repo.tx(async tx => {
      await tx.restore('p')
      await write(tx)
      await tx.delete('p')
    }, {scope: ChangeScope.BlockDefault})

    expect(await bagOf(value!.id)).toEqual({label: 'nested'})
    expect(await liveFieldRows(value!.id)).toEqual([])
    const [labelField] = await liveFieldRowsFor(LABEL_FIELD_ID)(value!.id)
    expect((await childrenRows(labelField!.id))
      .filter(v => v.deleted === 0).map(v => v.content)).toEqual(['nested'])
  })

  it('stays dormant in an un-flipped workspace', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    expect(await childrenRows('p')).toEqual([])

    await repo.mutate.delete({id: 'p'})
    await repo.mutate.restore({id: 'p'})

    expect(await cellValue('p')).toBe('done')
    expect(await childrenRows('p')).toEqual([])
  })

  it('the re-materialized children ride the restore undo entry (cmd-Z, then redo)', async () => {
    // Undo/redo replay drives rows to recorded snapshots with the same-tx pass
    // SKIPPED, so nothing re-materializes on replay. What makes cmd-Z correct
    // is that these writes happen INSIDE the restoring tx and are therefore
    // part of its snapshots.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await deleteAndRestore(repo)
    const [rebuilt] = await liveFieldRows('p')

    expect(await repo.undo(ChangeScope.BlockDefault)).toBe(true)
    const afterUndo = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', [rebuilt!.id])
    expect(afterUndo.deleted).toBe(1)

    expect(await repo.redo(ChangeScope.BlockDefault)).toBe(true)
    expect(await liveFieldRows('p')).toHaveLength(1)
    expect(await liveValueContents('p')).toEqual(['done'])
  })

  it('undoing the DELETE restores the original rows, and adds no duplicate field row', async () => {
    // The other way a tombstoned owner comes back. NOT a pin on the revival
    // rule — it passes with that deleted, because replay skips the same-tx pass
    // outright. It pins the CLAIM the rule rests on: that cmd-Z after a delete
    // rebuilds the subtree from the delete tx's own snapshots and needs no
    // revival handling, so no second field row for the same definition appears.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [original] = await liveFieldRows('p')

    await repo.mutate.delete({id: 'p'})
    expect(await repo.undo(ChangeScope.BlockDefault)).toBe(true)

    const restored = await liveFieldRows('p')
    expect(restored).toHaveLength(1)
    expect(restored[0]!.id).toBe(original!.id)
    expect(await liveValueContents('p')).toEqual(['done'])
  })

  it('a restore patch that DROPS a key reaps children the delete left live', async () => {
    // `tx.delete` (not the subtree mutator) tombstones the owner alone, so its
    // field row is still live when the restore lands. A restore whose patch
    // drops the key must reap it — which is why the reconciled name set spans
    // the BEFORE bag too, not just the restored one.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toHaveLength(1)

    await repo.tx(tx => tx.restore('p', {properties: {}}),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('does not resurrect a property the bag no longer carries', async () => {
    // Boundary guard, not a pin: with the cell key gone from both bags the
    // reconciled name set is empty, so no mutation of the revival rule can fail
    // this. It fences the direction #787 would take — reviving the TOMBSTONED
    // field row instead of minting a fresh one must not walk past the cell and
    // resurrect a property the user deleted through its children.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await repo.tx(tx => tx.unsetProperty('p', statusSchema),
      {scope: ChangeScope.BlockDefault})
    expect(await liveFieldRows('p')).toEqual([])

    await deleteAndRestore(repo)

    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('revives the ORIGINAL field/value rows rather than minting replacements', async () => {
    // Minting converges the value but abandons the tombstoned originals, so the
    // property's row identity does not survive a delete→restore round-trip and
    // two devices restoring the same block mint rival field rows for one
    // definition (#787).
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)

    await deleteAndRestore(repo)

    const restoredFields = await liveFieldRows('p')
    expect(restoredFields).toHaveLength(1)
    expect(restoredFields[0]!.id).toBe(field!.id)
    const restoredValues = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    expect(restoredValues).toHaveLength(1)
    expect(restoredValues[0]!.id).toBe(value!.id)
    expect(restoredValues[0]!.content).toBe('done')
  })

  it('reconnects user content nested under a revived value child', async () => {
    // A comment thread under a property value is arbitrary user content. Reviving
    // does not un-delete it — a restored block's own descendants stay
    // tombstoned — but it must stop being STRANDED: minting left it under a
    // tombstoned value child nothing would ever revive, so it was unreachable
    // and unrestorable for good.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.create({
      id: 'comment', workspaceId: WS, parentId: value!.id, orderKey: 'm', content: 'a note',
    }), {scope: ChangeScope.BlockDefault})

    await deleteAndRestore(repo)

    const comment = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['comment'])
    expect(comment.parent_id).toBe(value!.id)
    // Still tombstoned, but every ancestor is live again, so it is reachable and
    // the user can restore it.
    expect(comment.deleted).toBe(1)
    const ancestors = await sharedDb.db.getAll<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id IN (?, ?, ?)', [value!.id, field!.id, 'p'])
    expect(ancestors.map(a => a.deleted)).toEqual([0, 0, 0])
  })

  it('brings back the properties of a value row it revives, not just the value row', async () => {
    // §9 flat recognition: a value row can own properties of its own. The
    // revival restores the value row WITH its bag, so the value row is a
    // revived row too — and its own field rows must come back, or its cell
    // claims a property no child backs (the #778 shape, one level down).
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.setProperty(value!.id, statusSchema, 'nested'),
      {scope: ChangeScope.BlockDefault})
    const [nestedField] = await liveFieldRows(value!.id)

    await deleteAndRestore(repo)

    expect(await cellValue(value!.id)).toBe('nested')
    expect((await liveFieldRows(value!.id)).map(row => row.id)).toEqual([nestedField!.id])
    expect(await liveValueContents(value!.id)).toEqual(['nested'])
  })

  it('re-projects the cell from a field row sync left LIVE under the tombstoned owner', async () => {
    // A peer that never saw the delete re-delivers the field and value rows
    // live. The restore writes nothing under them, so nothing marked them
    // changed — but the revived owner's cell is still the pre-delete one, and
    // the children win (the test above, for the tombstoned-value shape).
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', [field!.id])
    await sharedDb.db.execute(
      'UPDATE blocks SET deleted = 0, content = ? WHERE id = ?', ['arrived', value!.id])

    await repo.mutate.restore({id: 'p'})

    expect((await liveFieldRows('p')).map(row => row.id)).toEqual([field!.id])
    expect(await cellValue('p')).toBe('arrived')
  })

  it('re-projects a revived value row from its own field row sync left live', async () => {
    // The same shape one level down: the value row comes back through the
    // owner's revival, and its OWN property was edited by a peer meanwhile.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.setProperty(value!.id, statusSchema, 'nested'),
      {scope: ChangeScope.BlockDefault})
    const [nestedField] = await liveFieldRows(value!.id)
    const [nestedValue] = (await childrenRows(nestedField!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', [nestedField!.id])
    await sharedDb.db.execute(
      'UPDATE blocks SET deleted = 0, content = ? WHERE id = ?', ['arrived', nestedValue!.id])

    await repo.mutate.restore({id: 'p'})

    expect(await cellValue(value!.id)).toBe('arrived')
  })

  it('does not mint into a field row sync left live and EMPTY under the tombstoned owner', async () => {
    // The peer deleted the value; its field row arrived live, its value as a
    // tombstone. The children say "unset", and the children win — minting the
    // stale cell back into that field row would resurrect the peer's delete.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', [field!.id])

    await repo.mutate.restore({id: 'p'})

    expect((await liveFieldRows('p')).map(row => row.id)).toEqual([field!.id])
    expect(await liveValueContents('p')).toEqual([])
    expect(await cellValue('p')).toBeUndefined()
  })

  it('does not mint into an empty live field row of a revived value row either', async () => {
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.setProperty(value!.id, statusSchema, 'nested'),
      {scope: ChangeScope.BlockDefault})
    const [nestedField] = await liveFieldRows(value!.id)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', [nestedField!.id])

    await repo.mutate.restore({id: 'p'})

    expect(await liveValueContents(value!.id)).toEqual([])
    expect(await cellValue(value!.id)).toBeUndefined()
  })

  it('keeps a key the SAME tx wrote on a value row that the revival brings back', async () => {
    // The value row comes back through its owner's revival, not its own — but
    // a name this tx wrote is the user's word, not an untouched one, so the
    // children may not override it the way they override a stale cell.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.setProperty(value!.id, statusSchema, 'nested'),
      {scope: ChangeScope.BlockDefault})
    const [nestedField] = await liveFieldRows(value!.id)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', [nestedField!.id])

    await repo.tx(async tx => {
      await tx.update(value!.id, {properties: {[statusSchema.name]: 'local-new'}})
      await tx.restore('p')
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue(value!.id)).toBe('local-new')
    expect(await liveValueContents(value!.id)).toEqual(['local-new'])
  })

  it('keeps a key the tx wrote when a LATER processor triggers the revival (pass two)', async () => {
    // MATERIALIZE's re-run pass sees only rows dirtied after its first pass,
    // with a merged baseline — so which keys a recursively revived row had
    // written must come from the tx's own write log, not from that event.
    const restorer = defineSameTxProcessor({
      name: 'test.restoreOnRequest',
      watches: {kind: 'field', table: 'blocks', fields: ['properties']},
      apply: async (event, ctx) => {
        for (const row of event.changedRows) {
          const target = row.after?.properties['restore']
          if (typeof target !== 'string') continue
          if ((await ctx.tx.get(target))?.deleted) await ctx.tx.restore(target)
        }
      },
    })
    await seedWorkspace('children')
    const {repo} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
    repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      sameTxProcessorsFacet.of(restorer, {source: 'test'}),
    ]))
    repo.setActiveWorkspaceId(WS)
    registerDefinition(repo, 'test-status-definition', STATUS_FIELD_ID, statusSchema)
    registerDefinition(repo, 'test-restore-trigger', 'field-restore-trigger', defineProperty('restore', {
      codec: codecs.string, defaultValue: '', changeScope: ChangeScope.BlockDefault,
    }))
    await createBlock(repo, 'p')
    await createBlock(repo, 'trigger')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'), {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.setProperty(value!.id, statusSchema, 'nested'),
      {scope: ChangeScope.BlockDefault})
    const [nestedField] = await liveFieldRows(value!.id)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', [nestedField!.id])

    await repo.tx(async tx => {
      await tx.update(value!.id, {properties: {[statusSchema.name]: 'local-new'}})
      await tx.update('trigger', {properties: {restore: 'p'}})
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue(value!.id)).toBe('local-new')
    expect(await liveValueContents(value!.id)).toEqual(['local-new'])
  })

  it('treats every key of a revived row CREATED in this tx as written by it', async () => {
    // A row created and tombstoned earlier in the same tx has no tx-start
    // state: all of its bag is this tx's own writing, so a value it cannot
    // carry is rejected rather than skipped as untouched legacy data.
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')

    await expect(repo.tx(async tx => {
      await tx.setProperty('p', statusSchema, 'fresh')
      const [field] = (await tx.childrenOf('p', undefined)).filter(c => c.isFieldForm === true)
      const [value] = await tx.childrenOf(field!.id, undefined)
      await tx.update(value!.id, {properties: {[statusSchema.name]: 123}})
      await deleteSubtreeInTx(tx, 'p')
      await tx.restore('p')
    }, {scope: ChangeScope.BlockDefault})).rejects.toThrow(/Cannot materialize property/)
  })

  it('drops a cell that moved while the row was dead, and re-projects from the child', async () => {
    // The mirror image of the test above, and the reason it is settled the same
    // way: an unobserved cell write and an unobserved child arrival reach the
    // revival in the SAME shape — a tombstoned value whose content disagrees
    // with the bag — so no rule can honour both. Declined: LWW by `updated_at`,
    // which would need a clock comparison between two rows to be right about
    // which device wrote last. The tie goes to the child instead, because §5
    // makes the children the only property truth that crosses sync and the cell
    // a local read surface. Nothing diverges either way — PROJECT rebuilds the
    // cell from the child in the same tx.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[statusSchema.name]: 'moved-on'}), 'p'])

    await repo.mutate.restore({id: 'p'})

    const values = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    expect(values).toHaveLength(1)
    expect(values[0]!.content).toBe('done')
    expect(await cellValue('p')).toBe('done')
  })

  it('keeps a value that arrived under the tombstoned row over the cell it diverged from', async () => {
    // The scalar twin of the list rule (#1010): revival re-materializes names
    // the tx never wrote, and sync-apply skips the parent-liveness trigger — so
    // a peer's edit lands on a value row while the owner is deleted. Post-flip
    // the children are the only property truth that crosses sync, so the cell
    // may not be allowed to overwrite one; doing so destroys text this device
    // never showed anyone.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    // The arrival: raw, because sync-apply never passes through `repo.tx` — it
    // moves the content and leaves the tombstone alone.
    await sharedDb.db.execute(
      'UPDATE blocks SET content = ? WHERE id = ?', ['arrived', value!.id])

    await repo.mutate.restore({id: 'p'})

    const live = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    expect(live.map(v => v.content)).toEqual(['arrived'])
    expect(await cellValue('p')).toBe('arrived')
  })

  it('keeps a field row respelled while the owner was deleted', async () => {
    // The same staleness one level up. A field row's content is machinery, but
    // `::[[Name]]` resolves to the same fieldId and is what a rename's clean
    // 1-for-1 leaves behind — so an arrival can respell the row while the owner
    // is down, and canonicalizing it on the way back reverts an edit the tx
    // never observed. Canonicalizing is still right on an OBSERVED write; the
    // test below the guard's twin pins that half.
    await seedWorkspace('children')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await repo.tx(tx => tx.setProperty(STATUS_FIELD_ID, aliasesProp, ['Status']),
      {scope: ChangeScope.BlockDefault})
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    await repo.mutate.delete({id: 'p'})
    // Content only: the alias resolves to the same block, so an arrival's
    // re-derive leaves `reference_target_id` exactly where it was.
    await sharedDb.db.execute(
      'UPDATE blocks SET content = ? WHERE id = ?', ['::[[Status]]', field!.id])

    await repo.mutate.restore({id: 'p'})

    expect((await liveFieldRows('p')).map(f => f.content)).toEqual(['::[[Status]]'])
  })

  it('canonicalizes a respelled field row on a write that DID observe intent', async () => {
    // The other side of that guard: `setProperty` is the user writing the
    // property, so the marked canonical form (§7) is restored under it.
    await seedWorkspace('children')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await repo.tx(tx => tx.setProperty(STATUS_FIELD_ID, aliasesProp, ['Status']),
      {scope: ChangeScope.BlockDefault})
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    await repo.tx(tx => tx.update(field!.id, {content: '::[[Status]]'}),
      {scope: ChangeScope.BlockDefault})

    await repo.tx(tx => tx.setProperty('p', statusSchema, 'next'),
      {scope: ChangeScope.BlockDefault})

    expect((await liveFieldRows('p')).map(f => f.content))
      .toEqual([propertyFieldContent(STATUS_FIELD_ID)])
  })

  it('does not revive a value the user deleted before the owner went down', async () => {
    // A field row keeps DIVERGENT value siblings as a surfaced conflict, so a
    // user can resolve one by deleting it. The owner's later subtree delete
    // tombstones the survivor too — and at revival time both are just
    // tombstoned value children, with nothing structural telling them apart.
    // Reviving both would put the resolved conflict back.
    //
    // So the ambiguity rule is the same at both levels: revive only what is
    // unambiguous. Several tombstoned values revive none, and the loop mints
    // one from the cell; the tombstones stay reachable under the live field row
    // rather than resurrected.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    await repo.tx(tx => tx.create({
      id: 'peer', workspaceId: WS, parentId: field!.id, orderKey: 'zz', content: 'rival',
    }), {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.delete('peer'), {scope: ChangeScope.BlockDefault})

    await deleteAndRestore(repo)

    // Field-row identity still survives — only the value level was ambiguous.
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.id).toBe(field!.id)
    const live = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    expect(live.map(v => v.content)).toEqual(['done'])
    const peer = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['peer'])
    expect(peer.deleted).toBe(1)
    expect(peer.parent_id).toBe(field!.id)
  })

  it('does not revive a value when sync left a live one under the tombstoned field row', async () => {
    // Sync-apply skips the parent-liveness trigger, so a LIVE value child can
    // sit under a tombstoned field row. The tombstone count alone then reads as
    // unambiguous while a competing sibling is live and simply excluded from it
    // — reviving would put two divergent values back.
    //
    // Same clause the field-row level already has: revive only when nothing
    // live is holding the slot.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [ownValue] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.create({
      id: 'arrived', workspaceId: WS, parentId: field!.id, orderKey: 'zz', content: 'rival',
    }), {scope: ChangeScope.BlockDefault})
    await repo.mutate.delete({id: 'p'})
    // The sync-shaped state: a live value under a tombstoned field row.
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id = ?', ['arrived'])

    await repo.mutate.restore({id: 'p'})

    // Nothing under the old field row was touched: the arrived value keeps its
    // OWN content. Asserting the content, not just the id — an id-only check
    // stayed green while the cell overwrote the text underneath it.
    const arrived = await sharedDb.db.get<{deleted: number; content: string}>(
      'SELECT deleted, content FROM blocks WHERE id = ?', ['arrived'])
    expect(arrived.content).toBe('rival')
    expect(arrived.deleted).toBe(0)
    const own = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', [ownValue!.id])
    expect(own.deleted).toBe(1)
    // The field row stayed dead and the caller minted, exactly as it did before
    // revival existed.
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.id).not.toBe(field!.id)
    expect((await childrenRows(fields[0]!.id))
      .filter(v => v.deleted === 0).map(v => v.content)).toEqual(['done'])
  })

  it('mints instead of reviving when the tombstone is ambiguous', async () => {
    // Two tombstoned field rows for one definition — an unset/re-set cycle
    // before the owner was deleted. Picking one would need a rule that is
    // deterministic across replicas AND right about which was live last; there
    // is no such rule that does not resurrect a row the user deleted on
    // purpose. Keep the ambiguous case on the minting behaviour.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [first] = await liveFieldRows('p')
    await repo.tx(tx => tx.unsetProperty('p', statusSchema),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    const [second] = await liveFieldRows('p')
    expect(second!.id).not.toBe(first!.id)

    await deleteAndRestore(repo)

    const restored = await liveFieldRows('p')
    expect(restored).toHaveLength(1)
    expect([first!.id, second!.id]).not.toContain(restored[0]!.id)
    expect((await childrenRows(restored[0]!.id))
      .filter(v => v.deleted === 0)[0]!.content).toBe('done')
  })

  it('leaves the tombstone alone when the same tx already wrote a live field row', async () => {
    // A field row the tx wrote by hand under the restored owner, then a bag
    // write naming its value. Identity is already decided — reviving the
    // tombstone on top would only add a duplicate, and folding a duplicate
    // RELOCATES its children, dragging the old value's comment thread onto the
    // new value. (The engine's own dual-write does not land here: on a row
    // revived in this tx it defers to the revival.)
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [oldField] = await liveFieldRows('p')
    const [oldValue] = (await childrenRows(oldField!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.create({
      id: 'comment', workspaceId: WS, parentId: oldValue!.id, orderKey: 'm', content: 'a note',
    }), {scope: ChangeScope.BlockDefault})
    await repo.mutate.delete({id: 'p'})

    await repo.tx(async tx => {
      await tx.restore('p')
      await tx.create({
        id: 'hand-field', workspaceId: WS, parentId: 'p', orderKey: 'a0',
        content: propertyFieldContent(STATUS_FIELD_ID),
        referenceTargetId: STATUS_FIELD_ID, isFieldForm: true,
      })
      await tx.create({
        id: 'hand-value', workspaceId: WS, parentId: 'hand-field', orderKey: 'a0', content: 'new',
      })
      await tx.update('p', {properties: {[statusSchema.name]: 'new'}})
    }, {scope: ChangeScope.BlockDefault})

    expect((await liveFieldRows('p')).map(row => row.id)).toEqual(['hand-field'])
    expect((await childrenRows('hand-field'))
      .filter(v => v.deleted === 0).map(v => v.content)).toEqual(['new'])
    // The old value's comment stayed put — not relocated onto the new value.
    const comment = await sharedDb.db.get<{deleted: number; parent_id: string}>(
      'SELECT deleted, parent_id FROM blocks WHERE id = ?', ['comment'])
    expect(comment.parent_id).toBe(oldValue!.id)
  })

  it('still mints when there is no tombstone to revive', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    // Cell-only: a raw bag write that no processor saw, so no field row ever
    // existed for this key.
    await sharedDb.db.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[statusSchema.name]: 'fresh'}), 'p'])
    await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})

    await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    expect((await childrenRows(fields[0]!.id))
      .filter(v => v.deleted === 0)[0]!.content).toBe('fresh')
  })

  it('a pre-existing undecodable cell value does not block the restore', async () => {
    // Why the exemption exists is at `UndecodableCellPolicy`; this pins the
    // regression it prevents — a restore that aborts on a key nobody touched.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    // Raw UPDATE: maintains the trigger-backed indexes, fires no processor —
    // the shape a legacy row or a sync arrival has locally. `tx.update` cannot
    // produce this state; the guard under test rejects it.
    await sharedDb.db.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[statusSchema.name]: null}), 'p'],
    )

    await deleteAndRestore(repo)

    const row = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', ['p'])
    expect(row.deleted).toBe(0)
    // The bad key is left exactly as the revival found it — no children, cell
    // junk intact. A real write to it still rejects.
    expect(await liveFieldRows('p')).toEqual([])
    await expect(
      repo.tx(tx => tx.update('p', {properties: {[statusSchema.name]: 42}}),
        {scope: ChangeScope.BlockDefault}),
    ).rejects.toThrow(/does not decode/)
  })
  it('a pre-existing value that decodes but cannot be RENDERED does not block the restore', async () => {
    // The second leg of the rejection. `codecs.ref().decode` accepts any
    // string, so a cell holding a NAME passes the decode and fails one step
    // later at `referenceBlockContentForId`, which refuses content that cannot
    // be read back as `((id))`. While the exemption covered only the decode,
    // this shape still aborted the restore — the same permanently
    // un-restorable row the exemption exists to prevent, reached the other way.
    const REL_FIELD_ID = 'field-rel-children'
    const relSchema = defineProperty<string>('rel', {
      codec: codecs.ref(),
      defaultValue: '',
      changeScope: ChangeScope.BlockDefault,
    })
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    registerDefinition(repo, 'test-rel-definition', REL_FIELD_ID, relSchema)
    // Raw UPDATE: the shape a legacy row or a sync arrival has locally.
    await sharedDb.db.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[statusSchema.name]: 'done', [relSchema.name]: 'Someone Else'}), 'p'],
    )

    await deleteAndRestore(repo)

    const row = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', ['p'])
    expect(row.deleted).toBe(0)
    // The key that CAN be carried came back with its value…
    expect(await liveValueContents('p')).toEqual(['done'])
    // …and the one that cannot is left exactly as the revival found it.
    expect(await liveFieldRowsFor(REL_FIELD_ID)('p')).toEqual([])
    expect((await bagOf('p'))[relSchema.name]).toBe('Someone Else')
  })
  it('still rejects an undecodable value the RESTORING tx itself writes', async () => {
    // The exemption above is scoped to "this tx wrote no property value". A tx
    // that restores AND raw-writes junk in one go must not launder past the
    // guard just because it happens to also revive the row.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await repo.mutate.delete({id: 'p'})

    await expect(
      repo.tx(async tx => {
        await tx.restore('p')
        await tx.update('p', {properties: {[statusSchema.name]: null}})
      }, {scope: ChangeScope.BlockDefault}),
    ).rejects.toThrow(/does not decode/)

    // Rolled back atomically — the restore went with it.
    const row = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', ['p'])
    expect(row.deleted).toBe(1)
  })
  it('a valid write to ANOTHER key does not make a junk key veto the restore', async () => {
    // The `createOrRestoreTargetBlock` shape (src/data/targets.ts): restore the
    // tombstone, then re-claim one key via `setProperty` in the SAME tx. The
    // rejection is per KEY, not per tx — a value the tx did not write stays
    // exempt even when the tx wrote a different one, or this whole restore
    // path aborts on a key nobody touched.
    await seedWorkspace('children')
    const repo = setup()
    const OTHER_FIELD_ID = 'field-other-children'
    const otherSchema = defineProperty<string>('other', {
      codec: codecs.string,
      defaultValue: '',
      changeScope: ChangeScope.BlockDefault,
    })
    repo.setRuntimeContributions(
      projectedPropertyDefinitionsFacet,
      'test-other-definition',
      [{
        metadata: {
          fieldId: OTHER_FIELD_ID, workspaceId: WS, createdAt: 1,
          name: otherSchema.name, changeScope: otherSchema.changeScope,
          hidden: false, origin: 'user' as const,
        },
        schema: otherSchema,
      }],
      {workspaceId: WS},
    )
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    // Raw UPDATE: fires no processor, so `status` holds a value no primitive
    // could have written — the legacy / sync-arrival shape.
    await sharedDb.db.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[statusSchema.name]: null}), 'p'],
    )
    await repo.mutate.delete({id: 'p'})

    await repo.tx(async tx => {
      await tx.restore('p')
      await tx.setProperty('p', otherSchema, 'fresh')
    }, {scope: ChangeScope.BlockDefault})

    const row = await sharedDb.db.get<{deleted: number}>(
      'SELECT deleted FROM blocks WHERE id = ?', ['p'])
    expect(row.deleted).toBe(0)
    // The written key materialized; the untouched junk key was left alone.
    const others = (await childrenRows('p')).filter(
      r => r.deleted === 0 && r.reference_target_id === OTHER_FIELD_ID)
    expect(others).toHaveLength(1)
    expect(await liveFieldRows('p')).toEqual([])
  })
  it('survives a same-tx re-run of the revival branch (issue #402 pass two)', async () => {
    // MATERIALIZE opts into `rerunOnDirtyRows`, and DERIVE — registered right
    // after it — stamps any row whose content changed. A restore that patches
    // content into a resolving `((ref))` therefore dirties the owner AFTER
    // materialize ran, re-entering the revival branch a second time in the same
    // tx. It converges only because `rerunBefore` reconstructs the same bag
    // pair; nothing else pins that, so pin it here: no duplicate field row, no
    // spurious rejection of the untouched junk key.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await createBlock(repo, 'target', 'a target')
    await sharedDb.db.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[statusSchema.name]: null, keep: 'x'}), 'p'],
    )
    await repo.mutate.delete({id: 'p'})

    await repo.tx(tx => tx.restore('p', {content: '((target))'}),
      {scope: ChangeScope.BlockDefault})

    const row = await sharedDb.db.get<{deleted: number; reference_target_id: string | null}>(
      'SELECT deleted, reference_target_id FROM blocks WHERE id = ?', ['p'])
    expect(row.deleted).toBe(0)
    // DERIVE really did stamp the owner after materialize — without this the
    // test would not be exercising the re-run at all.
    expect(row.reference_target_id).toBe('target')
    // One pass or two, the junk key stays unmaterialized and unrejected, and no
    // duplicate field row appears.
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('brings the properties back when the delete and the restore share ONE tx (#1211)', async () => {
    // Net, the owner went live → live, so nothing about it changed; only its
    // field rows did, live → dead. Read as a net diff that is the user unsetting
    // every key — the owner passing through a tombstone is in the write log.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')

    await repo.tx(async tx => {
      await deleteSubtreeInTx(tx, 'p')
      await tx.restore('p')
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('done')
    expect((await liveFieldRows('p')).map(row => row.id)).toEqual([field!.id])
    expect(await liveValueContents('p')).toEqual(['done'])
  })

  it('keeps the untouched keys when a same-tx delete + restore also writes one (#1211)', async () => {
    // The owner IS in MATERIALIZE's event here, with a LIVE tx-start state, so
    // it would take the diff path — which materializes only the key written.
    const NOTE_FIELD_ID = 'field-note-children'
    const noteSchema = defineProperty('note', {
      codec: codecs.string, defaultValue: '', changeScope: ChangeScope.BlockDefault,
    })
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    registerDefinition(repo, 'test-note-definition', NOTE_FIELD_ID, noteSchema)
    await repo.tx(tx => tx.setProperty('p', noteSchema, 'kept'), {scope: ChangeScope.BlockDefault})
    const [noteField] = await liveFieldRowsFor(NOTE_FIELD_ID)('p')

    await repo.tx(async tx => {
      await deleteSubtreeInTx(tx, 'p')
      await tx.restore('p')
      await tx.setProperty('p', statusSchema, 'new')
    }, {scope: ChangeScope.BlockDefault})

    expect(await bagOf('p')).toEqual({[statusSchema.name]: 'new', [noteSchema.name]: 'kept'})
    expect((await liveFieldRowsFor(NOTE_FIELD_ID)('p')).map(row => row.id)).toEqual([noteField!.id])
    expect(await liveValueContents('p')).toEqual(['new'])
  })

  it('revives the owner\'s own field row when the same tx unmarks a row moved under it (#1210)', async () => {
    // MATERIALIZE runs before DERIVE, so on its first pass the moved row still
    // carries the bit its old content earned and reads as the restored owner's
    // live field row — which leaves the owner's own tombstone where it lies.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [ownField] = await liveFieldRows('p')
    await createBlock(repo, 'q')
    await repo.tx(tx => tx.setProperty('q', statusSchema, 'other'), {scope: ChangeScope.BlockDefault})
    const [movedField] = await liveFieldRows('q')
    await repo.mutate.delete({id: 'p'})

    await repo.tx(async tx => {
      await tx.restore('p')
      await tx.move(movedField!.id, {parentId: 'p', orderKey: 'zz'})
      await tx.update(movedField!.id, {content: 'plain text'})
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('done')
    expect((await liveFieldRows('p')).map(row => row.id)).toEqual([ownField!.id])
    expect(await liveValueContents('p')).toEqual(['done'])
    expect(await cellValue('q')).toBeUndefined()
  })

  it('a pass-two revival reads PROJECT\'s unset as settled, not as the tx removing the key', async () => {
    // PROJECT unsets a key whose value no longer parses and keeps the rows for
    // the user to repair (§9) — a SETTLED write. When a later writer dirties the
    // revived row, the revival runs again, and its "what did this tx write" diff
    // has to start from a baseline that already holds that unset. From raw tx
    // start, the key reads as removed by this tx, and its rows get tombstoned.
    const COUNT_FIELD_ID = 'field-count-revival'
    const countSchema = defineProperty<number>('count', {
      codec: codecs.number, defaultValue: 0, changeScope: ChangeScope.BlockDefault,
    })
    const countFieldRows = liveFieldRowsFor(COUNT_FIELD_ID)
    await seedWorkspace('children')
    const repo = setup()
    registerDefinition(repo, 'test-count-definition', COUNT_FIELD_ID, countSchema)
    await createBlock(repo, 'p')
    await createBlock(repo, 'target', 'a target')
    await repo.tx(tx => tx.setProperty('p', countSchema, 5), {scope: ChangeScope.BlockDefault})
    const [field] = await countFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    // A peer's edit that landed while the owner was dead.
    await sharedDb.db.execute('UPDATE blocks SET content = ? WHERE id = ?', ['not a number', value!.id])

    await repo.tx(tx => tx.restore('p', {content: '((target))'}),
      {scope: ChangeScope.BlockDefault})

    const row = await sharedDb.db.get<{reference_target_id: string | null}>(
      'SELECT reference_target_id FROM blocks WHERE id = ?', ['p'])
    // DERIVE stamped the owner after MATERIALIZE, so the revival ran twice.
    expect(row.reference_target_id).toBe('target')
    expect((await bagOf('p'))[countSchema.name]).toBeUndefined()
    expect((await countFieldRows('p')).map(r => r.id)).toEqual([field!.id])
    expect((await childrenRows(field!.id)).filter(v => v.deleted === 0).map(v => v.content))
      .toEqual(['not a number'])
  })

  it('does not bring back a field row the restoring tx itself deleted under the live owner', async () => {
    // The revival brings back what the owner's death took down. A field row this
    // tx deleted AFTER restoring the owner is the user unsetting the property
    // through the tree, and neither reviving it nor minting from the cell may
    // undo that.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    // The sync-shaped state: the field row and its value live under the tombstone.
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id IN (?, ?)', [field!.id, value!.id])

    await repo.tx(async tx => {
      await tx.restore('p')
      await deleteSubtreeInTx(tx, field!.id)
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('mints a fresh field row for a key the tx writes after deleting its old one', async () => {
    // The write is the user's word for the key, so it materializes — but into a
    // new row, not the one this same tx deleted.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id IN (?, ?)', [field!.id, value!.id])

    await repo.tx(async tx => {
      await tx.restore('p')
      await deleteSubtreeInTx(tx, field!.id)
      await tx.update('p', {properties: {[statusSchema.name]: 'new'}})
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBe('new')
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.id).not.toBe(field!.id)
    expect(await liveValueContents('p')).toEqual(['new'])
  })

  it('revives the duplicate field row the owner\'s delete took, past one the tx deleted on its own', async () => {
    // Provenance is per tombstone, not per property: the one the cascade took
    // was live when the owner died, so the property was still set then.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'twin-field', workspaceId: WS, parentId: 'p', orderKey: 'zz',
        content: propertyFieldContent(STATUS_FIELD_ID),
      })
      await tx.create({
        id: 'twin-value', workspaceId: WS, parentId: 'twin-field', orderKey: keyAtStart(), content: 'other',
      })
    }, {scope: ChangeScope.BlockDefault})

    await repo.tx(async tx => {
      await deleteSubtreeInTx(tx, field!.id)
      await deleteSubtreeInTx(tx, 'p')
      await tx.restore('p')
    }, {scope: ChangeScope.BlockDefault})

    expect((await liveFieldRows('p')).map(row => row.id)).toEqual(['twin-field'])
    expect(await cellValue('p')).toBe('other')
  })

  it('revives the field row the owner\'s delete took over an older tombstone for the property', async () => {
    // An unset/re-set cycle leaves an older tombstone; with only the before-tx
    // view that pair is ambiguous and mints. The write log says which one died
    // with the owner.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    await repo.tx(tx => tx.unsetProperty('p', statusSchema), {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'), {scope: ChangeScope.BlockDefault})
    const [current] = await liveFieldRows('p')

    await repo.tx(async tx => {
      await deleteSubtreeInTx(tx, 'p')
      await tx.restore('p')
    }, {scope: ChangeScope.BlockDefault})

    expect((await liveFieldRows('p')).map(row => row.id)).toEqual([current!.id])
    expect(await liveValueContents('p')).toEqual(['done'])
  })

  it('a key written after the tx deleted its live field row does not revive an older one', async () => {
    // The tx's own delete of the row that was live outranks a tombstone from
    // before it, which was deleted before that row was ever made.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [older] = await liveFieldRows('p')
    await repo.tx(tx => tx.unsetProperty('p', statusSchema), {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'), {scope: ChangeScope.BlockDefault})
    const [current] = await liveFieldRows('p')
    const [currentValue] = (await childrenRows(current!.id)).filter(v => v.deleted === 0)
    await repo.mutate.delete({id: 'p'})
    await sharedDb.db.execute('UPDATE blocks SET deleted = 0 WHERE id IN (?, ?)', [current!.id, currentValue!.id])

    await repo.tx(async tx => {
      await tx.restore('p')
      await deleteSubtreeInTx(tx, current!.id)
      await tx.update('p', {properties: {[statusSchema.name]: 'new'}})
    }, {scope: ChangeScope.BlockDefault})

    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    expect([older!.id, current!.id]).not.toContain(fields[0]!.id)
    expect(await liveValueContents('p')).toEqual(['new'])
  })

  it('does not bring back a field row deleted before the owner, in one delete + restore tx', async () => {
    // Only the owner's subtree delete takes its field rows down AFTER the owner:
    // the cascade tombstones the root first. A field row that died while the
    // owner was still live was deleted on its own.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')

    await repo.tx(async tx => {
      await deleteSubtreeInTx(tx, field!.id)
      await deleteSubtreeInTx(tx, 'p')
      await tx.restore('p')
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toBeUndefined()
    expect(await liveFieldRows('p')).toEqual([])
  })

  it('unsets a key whose field row the reviving tx brought back and then deleted', async () => {
    // Net, that field row stayed dead, so no field diff shows its delete.
    await seedWorkspace('children')
    const repo = await seedMaterializedProperty()
    const [field] = await liveFieldRows('p')
    await repo.mutate.delete({id: 'p'})

    await repo.tx(async tx => {
      await tx.restore('p')
      await tx.setProperty('p', statusSchema, 'done')
      const revived = (await tx.childrenOf('p', undefined)).filter(row => row.isFieldForm === true)
      expect(revived.map(row => row.id)).toEqual([field!.id])
      await deleteSubtreeInTx(tx, field!.id)
    }, {scope: ChangeScope.BlockDefault})

    expect(await liveFieldRows('p')).toEqual([])
    expect(await cellValue('p')).toBeUndefined()
  })
})

describe('§9 recognition on the WRITE side (round-2 review fixes)', () => {
  const setupWithProperty = async (): Promise<{repo: Repo; fieldRowId: string; valueRowId: string}> => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    return {repo, fieldRowId: field!.id, valueRowId: value!.id}
  }

  it('a comment under a ref-typed value never projects junk into the owning cell', async () => {
    const {repo, valueRowId} = await setupWithProperty()
    // Make the VALUE ref-typed at the definition itself — its column stamps
    // to a definition id, the §9 parent-guard shape.
    await repo.tx(tx => tx.update(valueRowId, {content: `((${STATUS_FIELD_ID}))`}),
      {scope: ChangeScope.BlockDefault})
    const cellAfterValueEdit = await cellValue('p')

    // Editing a comment under that value must not treat the value as a
    // nested field row of the FIELD ROW and parse the comment as its value.
    await repo.tx(async tx => {
      await tx.create({
        id: 'comment', workspaceId: WS, parentId: valueRowId, orderKey: 'a',
        content: 'just a note',
      })
    }, {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.update('comment', {content: 'edited note'}),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('p')).toEqual(cellAfterValueEdit)
    const fieldRowCell = await sharedDb.db.get<{properties_json: string}>(
      'SELECT properties_json FROM blocks WHERE id = ?',
      [(await liveFieldRows('p'))[0]!.id],
    )
    expect(JSON.parse(fieldRowCell.properties_json)).toEqual({})
  })

  it('a bag write on a field row materializes its OWN nested field row (materialize-everything, §9)', async () => {
    const {repo, fieldRowId} = await setupWithProperty()
    await repo.tx(tx => tx.update(fieldRowId, {properties: {[statusSchema.name]: 'nested'}}),
      {scope: ChangeScope.BlockDefault})
    // Under the `::` grammar, field rows' bags materialize like everyone
    // else's: a MARKED nested field row lands beside the value child, and
    // recognition reclaims it at any depth (no cell-only carve-out).
    const children = (await childrenRows(fieldRowId)).filter(c => c.deleted === 0)
    const nested = children.filter(c => c.content === `::((${STATUS_FIELD_ID}))`)
    expect(nested).toHaveLength(1)
    const nestedValues = (await childrenRows(nested[0]!.id)).filter(c => c.deleted === 0)
    expect(nestedValues.map(v => v.content)).toEqual(['nested'])
  })

  it('setProperty on a value row dual-writes machinery under it (any-depth rule, §9)', async () => {
    const {repo, valueRowId} = await setupWithProperty()
    await repo.tx(tx => tx.setProperty(valueRowId, statusSchema, 'meta'),
      {scope: ChangeScope.BlockDefault})
    // A `::` child of a value row is that value's own field row — the cell
    // write lands AND the marked machinery nests under the value row.
    expect(await cellValue(valueRowId)).toBe('meta')
    const children = (await childrenRows(valueRowId)).filter(c => c.deleted === 0)
    const nested = children.filter(c => c.content === `::((${STATUS_FIELD_ID}))`)
    expect(nested).toHaveLength(1)
    const nestedValues = (await childrenRows(nested[0]!.id)).filter(c => c.deleted === 0)
    expect(nestedValues.map(v => v.content)).toEqual(['meta'])
  })
})

describe('merge keeps a ref-typed losing value interior, stamp intact (#19)', () => {
  it('the losing ref value survives as a hidden sibling with its stamp NOT cleared', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await seedDefinitionBlock(repo) // makes STATUS_FIELD_ID resolve as a definition
    await createBlock(repo, 'into')
    await createBlock(repo, 'from')
    // into wins the key; from's DIVERGENT value is ref-typed at the definition
    // block — the exact shape the OLD code had to stamp-clear to stop it
    // projecting as a hidden field row of `into`.
    await repo.tx(tx => tx.setProperty('into', statusSchema, 'kept'),
      {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('from', statusSchema, 'x'),
      {scope: ChangeScope.BlockDefault})
    const [intoField] = await liveFieldRows('into')
    const [fromField] = await liveFieldRows('from')
    const [fromValue] = (await childrenRows(fromField!.id)).filter(v => v.deleted === 0)
    await repo.tx(tx => tx.update(fromValue!.id, {content: `((${STATUS_FIELD_ID}))`}),
      {scope: ChangeScope.BlockDefault})
    expect((await childrenRows(fromField!.id)).find(v => v.id === fromValue!.id)?.reference_target_id)
      .toBe(STATUS_FIELD_ID)

    await repo.tx(async tx => {
      const into = await tx.get('into')
      const from = await tx.get('from')
      await mergeBlocksInTx(tx, {into: into!, from: from!, mergeProperties: intoProps => intoProps})
    }, {scope: ChangeScope.BlockDefault})

    expect(await cellValue('into')).toBe('kept')
    // The losing value survives as a SIBLING under into's status field row,
    // with its stamp INTACT — no unsound clear (#19). It's property-subtree
    // interior, so §9 keeps it out of the visible outline AND stops it
    // projecting as a Status field row of `into`.
    const survivor = await sharedDb.db.get<{deleted: number; parent_id: string; reference_target_id: string | null}>(
      'SELECT deleted, parent_id, reference_target_id FROM blocks WHERE id = ?',
      [fromValue!.id],
    )
    expect(survivor.deleted).toBe(0)
    expect(survivor.parent_id).toBe(intoField!.id)
    expect(survivor.reference_target_id).toBe(STATUS_FIELD_ID)
    // NOT a visible ordinary child of into (it's interior machinery)…
    await repo.tx(async tx => {
      const visible = await tx.childrenOf('into', undefined, {propertyChildren: 'none'})
      expect(visible.map(c => c.id)).not.toContain(fromValue!.id)
    }, {scope: ChangeScope.BlockDefault})
  })
})

describe('query-layer twin (core.childIds / core.children)', () => {
  it('default includes field rows in a flipped workspace; visible view opts out', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'content-child', workspaceId: WS, parentId: 'p', orderKey: 'm', content: 'note',
      })
    }, {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})

    const allIds = await repo.runQuery('core.childIds', {id: 'p'})
    expect(allIds).toHaveLength(2)
    const visibleIds = await repo.runQuery('core.childIds', {id: 'p', propertyChildren: 'none'})
    expect(visibleIds).toEqual(['content-child'])

    const visible = await repo.runQuery('core.children', {id: 'p', propertyChildren: 'none'}) as BlockData[]
    expect(visible.map(c => c.id)).toEqual(['content-child'])
  })

  it('leaves an UNMARKED look-alike visible in an un-flipped workspace', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'ref-child', workspaceId: WS, parentId: 'p', orderKey: 'a',
        content: '[[status]]', referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    // The child is field-row-SHAPED but UNMARKED (`[[status]]`, no `::`), so
    // `is_field_form` is not stamped and it is an ordinary reference block.
    // Only marked rows classify — which is the whole reason recognition no
    // longer needs to ask whether the workspace is flipped.
    const ids = await repo.runQuery('core.childIds', {id: 'p', propertyChildren: 'none'})
    expect(ids).toEqual(['ref-child'])
  })
})

describe('core.subtree visible-subtree exclusion (PR #386 review gap fix, §9)', () => {
  const setupFlippedWithDefinition = async (): Promise<Repo> => {
    await seedWorkspace('children')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'content-child', workspaceId: WS, parentId: 'p', orderKey: 'm', content: 'note',
      })
    }, {scope: ChangeScope.BlockDefault})
    await repo.tx(tx => tx.setProperty('p', statusSchema, 'done'),
      {scope: ChangeScope.BlockDefault})
    return repo
  }

  it('default includes the field row and its value child; visible view opts out', async () => {
    const repo = await setupFlippedWithDefinition()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)

    const visible = await repo.query.subtree({id: 'p', propertyChildren: 'none'}).load()
    expect(visible.map(r => r.id).sort()).toEqual(['content-child', 'p'])

    const all = await repo.query.subtree({id: 'p'}).load()
    expect(all).toHaveLength(4)
    expect(all.map(r => r.id)).toEqual(expect.arrayContaining([field!.id, value!.id]))
  })

  it('un-flipped workspace: subtree unchanged, including a row with a stamped reference_target_id (dormancy)', async () => {
    await seedWorkspace('cell')
    const repo = setup()
    await seedDefinitionBlock(repo)
    await createBlock(repo, 'p')
    await repo.tx(async tx => {
      await tx.create({
        id: 'ref-child', workspaceId: WS, parentId: 'p', orderKey: 'a',
        content: '[[status]]', referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    const rows = await repo.query.subtree({id: 'p'}).load()
    expect(rows.map(r => r.id).sort()).toEqual(['p', 'ref-child'])
  })

  it('subtree rooted AT the field row returns the field row + its value child (root exemption)', async () => {
    const repo = await setupFlippedWithDefinition()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)

    const rows = await repo.query.subtree({id: field!.id}).load()
    expect(rows.map(r => r.id).sort()).toEqual([field!.id, value!.id].sort())
  })

  it('subtree rooted at the VALUE child returns it plus comment children, including a ref-typed comment (interior root exemption)', async () => {
    const repo = await setupFlippedWithDefinition()
    const [field] = await liveFieldRows('p')
    const [value] = (await childrenRows(field!.id)).filter(v => v.deleted === 0)
    // A comment beneath the value child, itself ref-typed at the definition
    // block — the exact "stamped ref-typed VALUE row further down" shape
    // §9 says must never be pruned once the root is interior.
    await repo.tx(async tx => {
      await tx.create({
        id: 'comment', workspaceId: WS, parentId: value!.id, orderKey: 'a',
        content: `((${STATUS_FIELD_ID}))`, referenceTargetId: STATUS_FIELD_ID,
      })
    }, {scope: ChangeScope.BlockDefault})

    const rows = await repo.query.subtree({id: value!.id}).load()
    expect(rows.map(r => r.id).sort()).toEqual(['comment', value!.id].sort())
  })
})

describe('content <-> value codecs: an enum value child names a DECLARED option', () => {
  // `enum` splits its read/write strictness (codecs.ts): `encode` rejects
  // out-of-set values, `decode` only requires a string. The content -> encoded
  // path asks the WRITE side, because nothing downstream does and an off-menu
  // string would otherwise be published to the owner's cell verbatim (#1088).
  const currentOptionsSchema = defineProperty<string>('priority', {
    codec: codecs.enum(['low', 'high']),
    defaultValue: 'low',
    changeScope: ChangeScope.BlockDefault,
  })

  // The same property BEFORE 'urgent' was removed from its option list —
  // used to produce the child content exactly as it was stored back then.
  const legacyOptionsSchema = defineProperty<string>('priority', {
    codec: codecs.enum(['low', 'high', 'urgent']),
    defaultValue: 'low',
    changeScope: ChangeScope.BlockDefault,
  })

  it('refuses a value that is not a declared option', () => {
    // Plainly spelled, which is all it takes to type one by hand now (#1080).
    expect(() => valueChildContentToEncoded(currentOptionsSchema, 'bananas'))
      .toThrow(CodecError)
  })

  it('refuses it through the JSON spelling too, so the old form is no way in', () => {
    expect(() => valueChildContentToEncoded(currentOptionsSchema, '"bananas"'))
      .toThrow(CodecError)
  })

  it('refuses it through an ESCAPED envelope, the third route into the reader', () => {
    // A quote-shaped off-menu value escapes on the way out, so it comes back
    // through `contentToEncodedValue`'s envelope unwrap rather than through
    // the enum case. Asserted because that is a different return, and the
    // check has to sit downstream of every one of them.
    const content = encodedToValueChildContent(currentOptionsSchema, '"bananas"')
    expect(content).not.toBe('"bananas"') // it escaped, so the unwrap will fire
    expect(() => valueChildContentToEncoded(currentOptionsSchema, content))
      .toThrow(CodecError)
  })

  it('refuses a value whose option was REMOVED — the accepted cost of the above', () => {
    // Written while 'urgent' was still valid; the option list has since dropped
    // it. Post-flip the cell is derived purely from the children, so a device
    // that has only just synced them has no prior cell to grandfather this
    // from — "off-menu" has to have one answer. Nothing is destroyed: the row
    // keeps its text, and re-adding the option projects it again.
    //
    // Reaching this state through the UI is a separate matter: an option
    // removed while blocks still hold it is REFUSED, not applied — see
    // `propertyDefinitionChange.test.ts`. What is left is an option set that
    // moves in CODE, with no definition row edit to refuse (#1097).
    const content = propertyValueToChildContent(legacyOptionsSchema, 'urgent')
    expect(currentOptionsSchema.codec.decode('urgent')).toBe('urgent')
    expect(() => valueChildContentToEncoded(currentOptionsSchema, content))
      .toThrow(CodecError)
  })

  it('still canonicalizes values that ARE in the current option set', () => {
    const content = propertyValueToChildContent(currentOptionsSchema, 'high')
    expect(valueChildContentToEncoded(currentOptionsSchema, content)).toBe('high')
  })

  it('a genuine shape error still throws (decode failure is not swallowed)', () => {
    const numberSchema = defineProperty<number>('count', {
      codec: codecs.number,
      defaultValue: 0,
      changeScope: ChangeScope.BlockDefault,
    })
    expect(() => valueChildContentToEncoded(numberSchema, 'not-a-number')).toThrow()
  })
})

describe('propertyCellValueRejection asks what the projection will ask', () => {
  // The cell -> children direction and the children -> cell direction have to
  // agree about whether a codec's write side is enforced. When they did not,
  // a raw `tx.update({properties})` of an off-menu Choice value was ACCEPTED
  // here, its value child written, and the owner's key then dropped by the
  // projection that read the child back — with the writing tx long committed
  // and nothing reported. Refused at the write instead, so the tx rolls back.
  const choiceSchema = defineProperty<string>('status', {
    codec: codecs.enum(['open', 'done']),
    defaultValue: 'open',
    changeScope: ChangeScope.BlockDefault,
  })

  it('refuses an off-menu enum cell, which its own decode would have accepted', () => {
    // The leniency that made this reachable: decode says yes.
    expect(choiceSchema.codec.decode('bananas')).toBe('bananas')
    expect(propertyCellValueRejection(choiceSchema, 'bananas')).toMatchObject({reason: 'decode'})
  })

  it('accepts a declared option', () => {
    expect(propertyCellValueRejection(choiceSchema, 'done')).toBeNull()
  })

  // At MEMBER grain too. A cell is offered whole, but the projection reads it
  // back one value child at a time, so asking only the outer codec let a
  // `list(enum)` take an off-menu member — the list's decode is exactly as
  // lenient as its member's — and then dropped that member on the way back,
  // deriving a list one shorter with nothing reported.
  const choiceListSchema = defineProperty<readonly string[]>('tags', {
    codec: codecs.list(codecs.enum(['a', 'b'])) as AnyPropertySchema['codec'],
    defaultValue: [],
    changeScope: ChangeScope.BlockDefault,
  })

  it('refuses an off-menu MEMBER of a list of options', () => {
    expect(propertyCellValueRejection(choiceListSchema, ['a', 'bananas']))
      .toMatchObject({reason: 'decode'})
  })

  it('accepts a list whose members are all declared', () => {
    expect(propertyCellValueRejection(choiceListSchema, ['a', 'b'])).toBeNull()
  })

  // At every depth, because an `enum` nested in lists still declares an
  // option set. Two mechanisms hold this up and the cases below separate
  // them: the member CHAIN is walked when deciding whether the write side is
  // enforced, and the question is re-asked at every storage GRAIN — so a
  // depth the chain missed used to be accepted whole and then dropped by the
  // projection, and a depth the grain missed used to keep an off-menu value.
  it.each([1, 2, 3])('refuses an off-menu option nested %i list(s) deep', depth => {
    let codec = codecs.enum(['a', 'b']) as AnyPropertySchema['codec']
    let ok: unknown = 'a'
    let bad: unknown = 'retired'
    for (let i = 0; i < depth; i += 1) {
      codec = codecs.list(codec) as AnyPropertySchema['codec']
      ok = [ok]
      bad = [bad]
    }
    const nested = defineProperty<unknown>('tags', {
      codec, defaultValue: [], changeScope: ChangeScope.BlockDefault,
    })
    expect(propertyCellValueRejection(nested, bad)).not.toBeNull()
    expect(propertyCellValueRejection(nested, ok)).toBeNull()
  })

  it('and the projection agrees, rather than quietly returning a shorter list', () => {
    // The symptom the disagreement produced: this is what the cell would have
    // become if the write above had been accepted.
    const contents = encodedPropertyValueToChildContents(choiceListSchema, ['a', 'b'])
    expect(childContentsToEncodedPropertyValue(choiceListSchema, contents, undefined)).toEqual(['a', 'b'])
  })
})

describe('content <-> value codecs: only `enum` has its write side enforced', () => {
  // The membership check is scoped to `enum`, whose option set is a promise
  // to every consumer that switches on it. A codec a runtime extension
  // registers may use the SAME lenient-read/strict-write design for its own
  // reasons — decoding a retired value so it stays editable — and enforcing
  // its write side here would make every value child under it vanish from the
  // derived cell. Nothing in the tree has that asymmetry, so this is the only
  // thing holding the scope in place.
  const lenientReadSchema = defineProperty<string>('flavour', {
    codec: {
      type: 'test-lenient-read',
      encode: (v: string) => {
        if (v === 'retired') throw new CodecError('flavour', v)
        return v
      },
      decode: (j: unknown) => {
        if (typeof j !== 'string') throw new CodecError('flavour', j)
        return j
      },
    },
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })

  it('keeps a value the codec READS but will not WRITE, for a non-enum codec', () => {
    // JSON-spelled, because a codec outside the verbatim family takes the
    // default branch.
    expect(valueChildContentToEncoded(lenientReadSchema, '"retired"')).toBe('retired')
  })

  it('still canonicalizes through that codec when its write side accepts', () => {
    expect(valueChildContentToEncoded(lenientReadSchema, '"vanilla"')).toBe('vanilla')
  })

  it('and a genuine shape error still throws out of its decode', () => {
    expect(() => valueChildContentToEncoded(lenientReadSchema, '42')).toThrow(CodecError)
  })
})

describe('content <-> value codecs: an enum value child is spelled plainly', () => {
  // #1080: the text the UI shows for a Choice value has to be the text that
  // reads back as it, or the obvious correction is the one that loses the
  // property. Both `enum` and `strict-enum` build a codec whose type is
  // 'enum', so one branch covers the user-facing preset and the code-declared
  // one; the two differ only in what they do with the unset sentinel.
  const choiceSchema = defineProperty<string>('status', {
    codec: kernelValuePresetCoresById.enum.build({
      options: [{value: 'open', label: 'Open'}, {value: 'done', label: 'Done'}],
    }),
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })
  const strictSchema = defineProperty<string>('status', {
    codec: codecs.enum(['open', 'done']),
    defaultValue: 'open',
    changeScope: ChangeScope.BlockDefault,
  })

  it('writes the option value with no quotes, and reads it back', () => {
    expect(propertyValueToChildContent(strictSchema, 'done')).toBe('done')
    expect(valueChildContentToEncoded(strictSchema, 'done')).toBe('done')
  })

  it('still reads the JSON spelling every existing value child holds', () => {
    // No migration: these drift to the plain form on their next write.
    expect(valueChildContentToEncoded(strictSchema, '"open"')).toBe('open')
  })

  it('reads a hand-typed value with stray whitespace', () => {
    expect(valueChildContentToEncoded(strictSchema, '  done \n')).toBe('done')
  })

  describe('an option value that would be MISREAD is escaped, both ways', () => {
    // The trap this pins: the escape side and the unwrap side are one
    // predicate here (`needsEscape`'s enum clause is the negation of
    // `enumValueFromContent`), so extending one without the other is not
    // expressible. Each case below asserts the content is NOT the raw value
    // AND that it reads back — a one-way escape fails the second half.
    const cases: readonly (readonly [string, string])[] = [
      ['quote-shaped', '"open"'],
      ['reference-shaped', `((${SAMPLE_UUID}))`],
      ['alias-shaped', '[[Some Page]]'],
      ['edge whitespace', ' spaced '],
    ]
    for (const [label, option] of cases) {
      it(`round-trips a ${label} option value`, () => {
        const schema = defineProperty<string>('status', {
          codec: codecs.enum([option]),
          defaultValue: option,
          changeScope: ChangeScope.BlockDefault,
        })
        const content = propertyValueToChildContent(schema, option)
        expect(content).not.toBe(option)
        expect(valueChildContentToEncoded(schema, content)).toBe(option)
      })
    }
  })

  it('refuses a reference-shaped option typed in BARE, and reads its escaped form', () => {
    // The encoder escapes such an option, so bare content in that shape was
    // written by a hand-edit or a find-replace, not by the encoder. Accepting
    // it would decode as the option while leaving a LIVE span in the row: a
    // rename then rewrites the content, and the same row is off-menu
    // afterwards with the owner's key gone.
    const linkSchema = defineProperty<string>('status', {
      codec: codecs.enum(['[[Page]]', 'plain']),
      defaultValue: 'plain',
      changeScope: ChangeScope.BlockDefault,
    })
    expect(() => valueChildContentToEncoded(linkSchema, '[[Page]]')).toThrow(CodecError)
    // The spelling the encoder actually writes still round-trips, and the
    // legacy JSON one still reads — neither is bare reference-shaped.
    const escaped = propertyValueToChildContent(linkSchema, '[[Page]]')
    expect(valueChildContentToEncoded(linkSchema, escaped)).toBe('[[Page]]')
    expect(valueChildContentToEncoded(linkSchema, JSON.stringify('[[Page]]'))).toBe('[[Page]]')
  })

  it("the user-facing preset's unset sentinel round-trips as empty content", () => {
    // '' is the Choice preset's unset/default sentinel and is deliberately not
    // a configured option — the same spelling a cleared `ref` uses, which is
    // why this is asserted rather than assumed.
    expect(propertyValueToChildContent(choiceSchema, '')).toBe('')
    expect(valueChildContentToEncoded(choiceSchema, '')).toBe('')
  })

  it('empty content is refused for a code-declared strict enum', () => {
    // `strict-enum` has no unset sentinel — '' is simply not an option — so
    // the key reads unset and the row keeps its text, as for any other
    // off-menu value.
    expect(() => valueChildContentToEncoded(strictSchema, '')).toThrow(CodecError)
  })
})

describe('content <-> value codecs: blank numeric content is unparseable, not zero', () => {
  const numberSchema = defineProperty<number>('count', {
    codec: codecs.number,
    defaultValue: 0,
    changeScope: ChangeScope.BlockDefault,
  })

  // `Number('')` is 0 (not NaN), so a plain isFinite guard waves blank content
  // through as a real zero: clearing a value row would silently project 0 over
  // the cell instead of being treated as unparseable.
  it.each([['', 'empty'], ['   ', 'spaces'], ['\t\n', 'other whitespace']])(
    'rejects %j (%s) rather than coercing it to 0',
    content => {
      // The trap this pins, spelled out — if the guard regresses, `Number`
      // hands back a finite 0 and the throw below disappears.
      expect(Number(content)).toBe(0)
      expect(Number.isFinite(Number(content))).toBe(true)

      expect(() => valueChildContentToEncoded(numberSchema, content)).toThrow()
    },
  )

  it('still round-trips a real zero', () => {
    // The value blank must NOT be confused with: 0 has its own content ('0').
    const content = propertyValueToChildContent(numberSchema, 0)
    expect(content).toBe('0')
    expect(valueChildContentToEncoded(numberSchema, content)).toBe(0)
  })

  it('stores an unset optional number as empty content and still reads legacy null text', () => {
    const optionalNumberSchema = defineProperty('maybe-count', {
      codec: codecs.optionalNumber,
      defaultValue: undefined,
      changeScope: ChangeScope.BlockDefault,
    })
    expect(propertyValueToChildContent(optionalNumberSchema, undefined)).toBe('')
    expect(valueChildContentToEncoded(optionalNumberSchema, '')).toBeNull()
    expect(valueChildContentToEncoded(optionalNumberSchema, 'null')).toBeNull()
    expect(valueChildContentToEncoded(optionalNumberSchema, '0')).toBe(0)
    expect(() => valueChildContentToEncoded(optionalNumberSchema, ' ')).toThrow(CodecError)
  })
})

describe('content <-> value codecs: "null"-collision escaping (PR #386 review fix)', () => {
  // string-typed, null-accepting codec — the shape that exposed the bug:
  // an unescaped literal 'null' child content is ambiguous with the
  // encoded-null sentinel.
  const nullableStringSchema = defineProperty<string | undefined>('nullable-status', {
    codec: codecs.optionalString,
    defaultValue: undefined,
    changeScope: ChangeScope.BlockDefault,
  })

  it('the string value "null" is escaped to content, and round-trips back to the string', () => {
    const content = propertyValueToChildContent(nullableStringSchema, 'null')
    expect(content).toBe(JSON.stringify('null'))
    expect(content).not.toBe('null')
    expect(valueChildContentToEncoded(nullableStringSchema, content)).toBe('null')
  })

  it('the string value " null " (trims to the token) round-trips', () => {
    const content = propertyValueToChildContent(nullableStringSchema, ' null ')
    expect(valueChildContentToEncoded(nullableStringSchema, content)).toBe(' null ')
  })

  it('the string value \'"null"\' (a quoted-null literal) round-trips', () => {
    const content = propertyValueToChildContent(nullableStringSchema, '"null"')
    expect(valueChildContentToEncoded(nullableStringSchema, content)).toBe('"null"')
  })

  it('encoded null still materializes as content "null" and parses back to encoded null', () => {
    const content = encodedToValueChildContent(nullableStringSchema, null)
    expect(content).toBe('null')
    expect(valueChildContentToEncoded(nullableStringSchema, content)).toBeNull()
  })

  it.each(['', '""'])('preserves an existing optional string with content %j', content => {
    expect(valueChildContentToEncoded(nullableStringSchema, content)).toBe(content)
    expect(propertyValueToChildContent(nullableStringSchema, content)).toBe(content)
  })

  it('stores and reads a literal raw JSON null', () => {
    const rawJson = kernelValuePresetCoresById['raw-json']
    const schema = defineProperty('raw-value', {
      codec: rawJson.build(rawJson.defaultConfig),
      defaultValue: rawJson.defaultValue,
      changeScope: ChangeScope.BlockDefault,
    })
    expect(propertyValueToChildContent(schema, null)).toBe('null')
    expect(valueChildContentToEncoded(schema, 'null')).toBeNull()
    expect(() => valueChildContentToEncoded(schema, '')).toThrow(CodecError)
  })

  it('ordinary strings are stored verbatim, unchanged', () => {
    expect(propertyValueToChildContent(nullableStringSchema, 'hello')).toBe('hello')
    expect(valueChildContentToEncoded(nullableStringSchema, 'hello')).toBe('hello')

    const withQuotes = 'say "hi"'
    expect(propertyValueToChildContent(nullableStringSchema, withQuotes)).toBe(withQuotes)
    expect(valueChildContentToEncoded(nullableStringSchema, withQuotes)).toBe(withQuotes)
  })

  it('a non-null-accepting string schema stores "null" verbatim — no escaping needed', () => {
    // statusSchema (codecs.string) throws on decode(null), so the sentinel
    // never applies to it and there's nothing to escape.
    const content = propertyValueToChildContent(statusSchema, 'null')
    expect(content).toBe('null')
    expect(valueChildContentToEncoded(statusSchema, content)).toBe('null')
  })
})

describe('content <-> value codecs: a JSON-spelled value child carries no span (#1061, #749)', () => {
  // Asserted on the real parsers, not on a spelling.
  const jsonSchema = defineProperty<unknown>('blob', {
    codec: codecs.unsafeIdentity<unknown>(),
    defaultValue: null,
    changeScope: ChangeScope.BlockDefault,
  })
  const listSchema = defineProperty<unknown[]>('generic-list', {
    codec: codecs.list(codecs.unsafeIdentity<unknown>()),
    defaultValue: [],
    changeScope: ChangeScope.BlockDefault,
  })
  const UUID = SAMPLE_UUID
  const VALUES: unknown[] = [
    `((${UUID}))`,
    `see !((${UUID})) and [Mary](((${UUID})))`,
    '[[Some Page]]',
    [[1]],
    [[['nested']]],
    {'[[key]]': [`((${UUID}))`], 'q"[[': 'back\\[[slash'},
  ]

  it.for(VALUES.map(value => [JSON.stringify(value), value] as const))(
    'stores %s as JSON no reference reader reads a span in', ([, value]) => {
    const contents = [
      encodedToValueChildContent(jsonSchema, value),
      ...encodedPropertyValueToChildContents(listSchema, [value]),
    ]
    for (const content of contents) {
      expect(parseReferences(content), content).toEqual([])
      expect(parseBlockRefs(content), content).toEqual([])
      expect(valueChildContentToEncoded(jsonSchema, content)).toEqual(value)
    }
  })

  it('reads content stored before the escape exactly as it always did', () => {
    for (const value of VALUES) {
      const legacy = JSON.stringify(value)
      expect(valueChildContentToEncoded(jsonSchema, legacy)).toEqual(value)
      expect(childContentsToEncodedPropertyValue(listSchema, [legacy], undefined)).toEqual([value])
    }
  })

  it('keeps a lone opener as written, so the stored text stays readable', () => {
    for (const value of ['Book (2019)', {'a[0]': 'f(x)'}, ['x [1]', [2]], [1, [2]]]) {
      expect(encodedToValueChildContent(jsonSchema, value)).toBe(JSON.stringify(value))
    }
  })
})

describe('content <-> value codecs: escaping strings content cannot hold as itself (#688)', () => {
  const urlSchema = defineProperty<string>('link', {
    codec: codecs.url,
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })
  const UUID = SAMPLE_UUID

  // Every §7 span form, marked and unmarked. The marked ones are the ones that
  // DELETE the property; the rest make a string value a live reference. The
  // predicate is `isWholeContentReference` — the parser itself, plus the embed
  // marker — rather than a second copy of the grammar, so a form added to it is
  // covered here for free.
  const GRAMMAR_SHAPED = [
    `::((${UUID}))`,
    '::[[Some Page]]',
    `::[Mary](((${UUID})))`,
    `((${UUID}))`,
    '[[Some Page]]',
    `[Mary](((${UUID})))`,
    `  ::((${UUID}))  `,
  ]

  it.each(GRAMMAR_SHAPED)('escapes %j and round-trips it exactly', value => {
    for (const schema of [statusSchema, urlSchema]) {
      const content = propertyValueToChildContent(schema, value)
      expectEscapedEnvelope(schema, value, content)
    }
  })

  it('escapes a lone surrogate and a NUL, which the content column would return as U+FFFD', () => {
    for (const value of ['a\uD800b', 'a\uDC00b', '\uD800', 'a\u0000b', '\u0000']) {
      const content = propertyValueToChildContent(statusSchema, value)
      // JSON spells it `\ud800` — pure ASCII, so nothing below the content
      // column has an ill-formed sequence to replace.
      expectEscapedEnvelope(statusSchema, value, content)
      // ...and specifically ASCII-escaped, which is what the content column
      // needs — a raw one there comes back as U+FFFD.
      expect(/[\uD800-\uDFFF]/.test(content)).toBe(false)
      expect(content).not.toContain('\u0000')
    }
  })

  it('leaves strings content CAN hold verbatim (valid pairs, controls, padding)', () => {
    for (const value of ['a😀b', 'a\u0001\u001Fb', '  padded  ', 'a\r\nb', '((']) {
      expect(propertyValueToChildContent(statusSchema, value)).toBe(value)
      expect(valueChildContentToEncoded(statusSchema, value)).toBe(value)
    }
  })

  // The recursion's job: without it the escaped content of `'"::((id))"'` and
  // of `'::((id))'` would be the same string, so one of the two could not come
  // back. Nesting is what makes the escape injective.
  it('a value that is ITSELF a quoted escapable string nests one level deeper', () => {
    const inner = `::((${UUID}))`
    const quoted = JSON.stringify(inner)
    expectEscapedEnvelope(statusSchema, quoted,
      propertyValueToChildContent(statusSchema, quoted))
    expect(propertyValueToChildContent(statusSchema, quoted))
      .not.toBe(propertyValueToChildContent(statusSchema, inner))
    for (const value of [inner, quoted, JSON.stringify(quoted)]) {
      const content = propertyValueToChildContent(statusSchema, value)
      expect(valueChildContentToEncoded(statusSchema, content)).toBe(value)
    }
  })

  // A quoted string whose inner text needs NO escaping must stay verbatim, or
  // the decode would unquote a value the user actually typed with quotes.
  it('an ordinary quoted string is still stored verbatim, quotes and all', () => {
    const value = '"hello"'
    expect(propertyValueToChildContent(statusSchema, value)).toBe(value)
    expect(valueChildContentToEncoded(statusSchema, value)).toBe(value)
  })

  // The EMBED forms. `((id))` was escaped and `!((id))` was
  // not, though they differ by one character and the inline reader indexes
  // both — so a merge rewrote the second and silently edited the value.
  it.each([
    [`!((${SAMPLE_UUID}))`],
    ['![[Some Page]]'],
    [`  !((${SAMPLE_UUID}))  `],
  ])('escapes the embed form %j, which the whole-block reader alone misses', value => {
    const content = propertyValueToChildContent(statusSchema, value)
    expect(content).not.toBe(value)
    expect(valueChildContentToEncoded(statusSchema, content)).toBe(value)
  })

  // Quote-wrapping alone was treated as "this is an escaped
  // envelope", so text a PERSON wrote with quotes lost them on the way back.
  // A real envelope carries no literal span opener; this content does.
  it('does not unwrap quoted text that escapeContent could not have produced', () => {
    for (const content of ['"[[Page]]"', `"::((${SAMPLE_UUID}))"`, '"(x)"']) {
      expect(valueChildContentToEncoded(statusSchema, content)).toBe(content)
    }
  })

  // ...while a real envelope still unwraps, including one whose PAYLOAD is a
  // quoted string (the nesting case), which is what stops the discriminator
  // from being "never unwrap".
  it('still unwraps a genuine envelope', () => {
    for (const value of [`::((${SAMPLE_UUID}))`, '[[Page]]', '"null"', 'a\uD800b']) {
      const content = propertyValueToChildContent(statusSchema, value)
      expect(valueChildContentToEncoded(statusSchema, content)).toBe(value)
    }
  })

  // The ref codec renders `((id))` DELIBERATELY (#16) — that branch runs before
  // the string one and must not start escaping its own canonical form.
  it('does not touch the ref codec, whose value content IS a span by design', () => {
    const refSchema = defineProperty<string>('rel', {
      codec: codecs.ref(), defaultValue: '', changeScope: ChangeScope.BlockDefault,
    })
    const content = propertyValueToChildContent(refSchema, UUID)
    expect(content).toBe(`((${UUID}))`)
    expect(valueChildContentToEncoded(refSchema, content)).toBe(UUID)
  })
})

describe('content <-> value codecs: reference value decoding', () => {
  const refSchema = defineProperty<string>('related', {
    codec: codecs.ref(),
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })
  const optionalRefSchema = defineProperty<string | undefined>('maybe-related', {
    codec: codecs.optionalRef(),
    defaultValue: undefined,
    changeScope: ChangeScope.BlockDefault,
  })

  it('uses a blank optional ref only after all populated or pending peers', () => {
    const blank = {content: ''}
    const pending = {content: '[[pending]]'}
    const target = {content: '((chosen))'}
    for (const [peer, expected] of [[pending, 'previous'], [target, 'chosen']] as const) {
      const rows = [blank, peer, target]
      expect(childContentsToEncodedPropertyValue(optionalRefSchema, rows, 'previous')).toBe(expected)
      expect(scalarValueRow(optionalRefSchema, rows)).toBe(peer)
      expect(scalarValueRow(optionalRefSchema, rows, '((new))')).toBe(peer)
    }
    expect(childContentsToEncodedPropertyValue(optionalRefSchema, [blank, 'unreadable'], 'previous')).toBeNull()
    expect(scalarValueRow(optionalRefSchema, [blank, {content: 'unreadable'}])).toBe(blank)
  })

  it('writes a ref value as `((id))`, not the bare id', () => {
    expect(propertyValueToChildContent(refSchema, 'block-abc')).toBe('((block-abc))')
    expect(encodedToValueChildContent(refSchema, 'block-abc')).toBe('((block-abc))')
  })

  // Regression: `referenceBlockContentForId` was hardened to
  // refuse ids it cannot round-trip, which made the ordinary "clear a ref
  // property" path — `codecs.ref` encodes a cleared value as EXACTLY `''` —
  // throw and roll back the whole transaction. An empty ref is the ABSENCE of a
  // reference, so it renders as empty content: the row survives, its derived
  // column stays NULL, and the projection reads the key as unset.
  it('renders an exactly-empty ref as empty content, but rejects a whitespace-only id', () => {
    expect(propertyValueToChildContent(refSchema, '')).toBe('')
    expect(encodedToValueChildContent(refSchema, '')).toBe('')
    // A whitespace-only id is a MALFORMED reference, not a clear:
    // matching it as "empty" would silently unset the property; it must reach
    // `referenceBlockContentForId`, which throws on whitespace/parens ids.
    expect(() => propertyValueToChildContent(refSchema, '   ')).toThrow()
    expect(() => encodedToValueChildContent(refSchema, '   ')).toThrow()
  })

  it('reads the bare id back out of the `((id))` span', () => {
    const content = propertyValueToChildContent(refSchema, 'block-abc')
    expect(valueChildContentToEncoded(refSchema, content)).toBe('block-abc')
  })

  it('accepts the aliased blockref form, keeping the id and dropping the label', () => {
    // `[label](((uuid)))` is the other id-carrying form — the one a rename or
    // merge rewrite pins a span to. A ref VALUE written that way still names
    // an id, so it decodes; the label is display text the cell has no room for.
    const uuid = '0123abcd-4567-89ef-0123-456789abcdef'
    expect(valueChildContentToEncoded(refSchema, `[Mary](((${uuid})))`)).toBe(uuid)
  })

  it('rejects prose typed into a ref value instead of coercing it', () => {
    // "people will type text into ref properties, like logs" — the codec
    // throws → the projection skips it → the cell key reads unset while the
    // row text is preserved.
    expect(() =>
      valueChildContentToEncoded(refSchema, 'saw a bug in prod today'),
    ).toThrow()
  })

  it.each([refSchema, optionalRefSchema])('accepts resolved names for $name and rejects unresolved names', schema => {
    expect(valueChildContentToEncoded(schema, {content: '[[Page]]', referenceTargetId: 'page-target'}))
      .toBe('page-target')
    expect(() => valueChildContentToEncoded(schema, '[[Page]]')).toThrow()
    expect(() => valueChildContentToEncoded(schema, {content: '[[Page]]', referenceTargetId: null})).toThrow()
    expect(() => valueChildContentToEncoded(schema, {content: '::[[Page]]', referenceTargetId: 'page-target'})).toThrow()
    expect(() => valueChildContentToEncoded(schema, {content: 'prose', referenceTargetId: 'stale-target'})).toThrow()
  })

  it('rejects the MARKED id-carrying form — `::((id))` is a field row, not a value', () => {
    // §7: the marker makes the row machinery. Load-bearing through
    // find-replace, whose guard asks this function about PROPOSED content.
    expect(() => valueChildContentToEncoded(refSchema, `::((${STATUS_FIELD_ID}))`))
      .toThrow()
  })

  it('stores an unset optional ref as empty content and still reads legacy null text', () => {
    expect(propertyValueToChildContent(optionalRefSchema, undefined)).toBe('')
    expect(valueChildContentToEncoded(optionalRefSchema, '')).toBeNull()
    expect(valueChildContentToEncoded(optionalRefSchema, 'null')).toBeNull()
    expect(() => valueChildContentToEncoded(optionalRefSchema, ' ')).toThrow(CodecError)
    expect(() => valueChildContentToEncoded(refSchema, '')).toThrow(CodecError)
  })
})

describe('root rows are never filtered (§9 root exemption, WRITE-side)', () => {
  it('a root block whose content is ((fieldId)) still appears in tx.childrenOf(null, ws)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await repo.tx(async tx => {
      await tx.create({
        id: 'root-status', workspaceId: WS, parentId: null, orderKey: 'r0',
        content: `((${STATUS_FIELD_ID}))`,
      })
    }, {scope: ChangeScope.BlockDefault})

    // The derive processor stamped this root row's reference_target_id from
    // its id-addressed content in the same tx — it looks exactly like a
    // field row by column, but a root row is positionally user content,
    // never a field row (nothing OWNS it).
    const stamped = await sharedDb.db.get<{reference_target_id: string | null}>(
      'SELECT reference_target_id FROM blocks WHERE id = ?', ['root-status'],
    )
    expect(stamped.reference_target_id).toBe(STATUS_FIELD_ID)

    await repo.tx(async tx => {
      const roots = await tx.childrenOf(null, WS)
      expect(roots.map(r => r.id)).toContain('root-status')
    }, {scope: ChangeScope.BlockDefault})
  })
})

describe('materialize-everything: no cell-only carve-outs remain (§9 flat grammar)', () => {
  it('an unmarked ((fieldId)) row is not a field row — its bag dual-writes normally', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'host')
    await repo.tx(async tx => {
      await tx.create({
        id: 'p', workspaceId: WS, parentId: 'host', orderKey: 'a', content: 'ordinary',
      })
    }, {scope: ChangeScope.BlockDefault})

    // Both writes in the SAME tx. Under the marked grammar an UNMARKED
    // `((fieldId))` is a plain reference block, full stop — the old
    // prospective-field-row gate (which kept this write cell-only) is
    // deleted, and machinery dual-writes under `p` like any block.
    await repo.tx(async tx => {
      await tx.update('p', {content: `((${STATUS_FIELD_ID}))`})
      await tx.setProperty('p', statusSchema, 'v')
    }, {scope: ChangeScope.BlockDefault})

    // The target stamped (every form × marked/unmarked derives)…
    const row = await sharedDb.db.get<{reference_target_id: string | null; is_field_form: number | null}>(
      'SELECT reference_target_id, is_field_form FROM blocks WHERE id = ?', ['p'],
    )
    expect(row.reference_target_id).toBe(STATUS_FIELD_ID)
    // …but the BIT did not — unmarked never classifies…
    expect(row.is_field_form).toBeNull()
    // …the cell carries the property, and the backing machinery nests
    // under `p` (marked field row + value child).
    expect(await cellValue('p')).toBe('v')
    const fields = await liveFieldRows('p')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.content).toBe(`::((${STATUS_FIELD_ID}))`)
  })

  it('a MARKED field row still dual-writes its own bag (no prospective suppression either)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'host2')
    await repo.tx(async tx => {
      await tx.create({
        id: 'p2', workspaceId: WS, parentId: 'host2', orderKey: 'a', content: 'ordinary',
      })
    }, {scope: ChangeScope.BlockDefault})

    // Content flips to the MARKED form and a property write lands in the
    // same tx: `p2` IS (about to be) a field row, and materialize-everything
    // still dual-writes its bag — nested machinery is reclaimable at any
    // depth, so no suppression exists.
    await repo.tx(async tx => {
      await tx.update('p2', {content: `::((${STATUS_FIELD_ID}))`})
      await tx.setProperty('p2', statusSchema, 'v')
    }, {scope: ChangeScope.BlockDefault})

    const row = await sharedDb.db.get<{reference_target_id: string | null; is_field_form: number | null}>(
      'SELECT reference_target_id, is_field_form FROM blocks WHERE id = ?', ['p2'],
    )
    expect(row.reference_target_id).toBe(STATUS_FIELD_ID)
    expect(row.is_field_form).toBe(1)
    expect(await cellValue('p2')).toBe('v')
    const fields = await liveFieldRows('p2')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.content).toBe(`::((${STATUS_FIELD_ID}))`)
  })

  it('a ROOT block materializes its bag (root rows are never field rows)', async () => {
    await seedWorkspace('children')
    const repo = setup()
    await createBlock(repo, 'root-p', `((${STATUS_FIELD_ID}))`)

    await repo.tx(tx => tx.setProperty('root-p', statusSchema, 'v'),
      {scope: ChangeScope.BlockDefault})

    expect(await cellValue('root-p')).toBe('v')
    const fields = await liveFieldRows('root-p')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.content).toBe(`::((${STATUS_FIELD_ID}))`)
    const values = (await childrenRows(fields[0]!.id)).filter(v => v.deleted === 0)
    expect(values.map(v => v.content)).toEqual(['v'])
  })
})

describe('block-type typeify amendments materialize in the same tx (§5/§9 processor-order fix)', () => {
  it('types, block-type:label, and alias each get a backing field row + value child', async () => {
    await seedWorkspace('children')
    const repo = setup()
    // Tag a fresh block block-type — the same-tx typeify processor (registered
    // FIRST in KERNEL_SAME_TX_PROCESSORS) amends its bag with PAGE_TYPE (raw
    // `types` write), a label, and an alias — all bag writes that, in a
    // flipped workspace, the materialize processor (registered right after
    // typeify, ahead of derive) must dual-write into field/value children in
    // this SAME tx rather than leaving them pending until the next edit.
    await repo.tx(async tx => {
      await tx.create({
        id: 'book', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Book',
        properties: addBlockTypeToProperties({}, BLOCK_TYPE_TYPE),
      })
    }, {scope: ChangeScope.BlockDefault})

    // The seeded kernel property definitions (types / alias / block-type
    // label) resolve by code-owned identity — no DB materialization of the
    // definition blocks themselves is required for `setProperty` /
    // `tx.update({properties})` to dual-write against their fieldId.
    const fieldIds: Record<string, string> = {
      types: propertyDefinitionBlockId(WS, typesProp.seedKey),
      alias: propertyDefinitionBlockId(WS, aliasesProp.seedKey),
      'block-type:label': propertyDefinitionBlockId(WS, blockTypeLabelProp.seedKey),
    }
    for (const [name, fieldId] of Object.entries(fieldIds)) {
      const fields = (await childrenRows('book')).filter(
        c => c.deleted === 0 && c.reference_target_id === fieldId,
      )
      expect(fields, `${name} field row`).toHaveLength(1)
      const values = (await childrenRows(fields[0]!.id)).filter(v => v.deleted === 0)
      expect(values.length, `${name} value child`).toBeGreaterThan(0)
    }
  })
})

describe('multi-value properties are N sibling value children (km-h1hy)', () => {
  const TAGS_FIELD_ID = 'field-tags-children'
  const PEOPLE_FIELD_ID = 'field-people-children'
  const BAG_FIELD_ID = 'field-bag-children'

  /** `string-list`: the preset behind the kernel's own `types` and `alias`. */
  const tagsSchema = defineProperty<readonly string[]>('tags', {
    codec: kernelValuePresetCoresById['string-list'].build(),
    defaultValue: [],
    changeScope: ChangeScope.BlockDefault,
  })
  /** `refList`: members are `((id))` spans, like a scalar ref. */
  const peopleSchema = defineProperty<readonly string[]>('people', {
    codec: codecs.refList(),
    defaultValue: [],
    changeScope: ChangeScope.BlockDefault,
  })
  /** `list`: the identity codec over unknown members — what synthesis picks
   *  for an importer's array-valued key. */
  const bagSchema = defineProperty<unknown[]>('bag', {
    codec: codecs.list(codecs.unsafeIdentity<unknown>()),
    defaultValue: [],
    changeScope: ChangeScope.BlockDefault,
  })

  const setupWithLists = async (): Promise<Repo> => {
    await seedWorkspace('children')
    const repo = setup()
    registerDefinition(repo, 'test-tags-definition', TAGS_FIELD_ID, tagsSchema)
    registerDefinition(repo, 'test-people-definition', PEOPLE_FIELD_ID, peopleSchema)
    registerDefinition(repo, 'test-bag-definition', BAG_FIELD_ID, bagSchema)
    return repo
  }

  const fieldRowFor = async (parentId: string, fieldId: string): Promise<ChildRow> => {
    const rows = (await liveFieldRowsFor(fieldId)(parentId))
    expect(rows).toHaveLength(1)
    return rows[0]!
  }

  /** The member contents under a field row, in sibling order — the shape the
   *  whole slice is about, read the way the projection reads it. */
  const memberContents = async (parentId: string, fieldId: string): Promise<string[]> => {
    const field = await fieldRowFor(parentId, fieldId)
    return (await childrenRows(field.id))
      .filter(v => v.deleted === 0)
      .map(v => v.content)
  }

  /** A valid order key after everything currently under `parentId` — hand-
   *  written keys are not fractional indices and the generator refuses them. */
  const appendKey = async (parentId: string): Promise<string> =>
    keysBetween((await childrenRows(parentId)).at(-1)?.order_key ?? null, null, 1)[0]!

  const memberRows = async (parentId: string, fieldId: string): Promise<ChildRow[]> => {
    const field = await fieldRowFor(parentId, fieldId)
    return (await childrenRows(field.id)).filter(v => v.deleted === 0)
  }

  describe('materialize: one child per member', () => {
    it('string-list writes one plain child per member, in list order', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta', 'gamma']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['alpha', 'beta', 'gamma'])
      expect((await bagOf('p')).tags).toEqual(['alpha', 'beta', 'gamma'])
    })

    it('refList writes each member as an `((id))` span with its column stamped', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['mary-id', 'john-id']),
        {scope: ChangeScope.BlockDefault})

      const members = await memberRows('p', PEOPLE_FIELD_ID)
      expect(members.map(m => m.content)).toEqual(['((mary-id))', '((john-id))'])
      // Each member is a real reference to reference maintenance — which is
      // the whole reason a refList is not stored as JSON ids.
      expect(members.map(m => m.reference_target_id)).toEqual(['mary-id', 'john-id'])
      // The cell still keeps bare ids.
      expect((await bagOf('p')).people).toEqual(['mary-id', 'john-id'])
    })

    it('a list member that is itself an object is JSON at MEMBER grain', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', bagSchema, [{a: 1}, 'plain', 2]),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', BAG_FIELD_ID)).toEqual(['{"a":1}', '"plain"', '2'])
      expect((await bagOf('p')).bag).toEqual([{a: 1}, 'plain', 2])
    })

    it('an EXPLICITLY empty list keeps its key; unsetting removes the field row', async () => {
      // The live field row is what tells the two apart. Reading an empty list
      // as an absent key made the write disappear — `getProperty` would answer
      // the schema's `defaultValue`, which is a different value for any list
      // schema whose default is not `[]`.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, []),
        {scope: ChangeScope.BlockDefault})

      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      expect((await childrenRows(field.id)).filter(v => v.deleted === 0)).toEqual([])
      expect((await bagOf('p')).tags).toEqual([])

      // Unsetting is what removes the key, and it takes the field row with it.
      await repo.tx(tx => tx.unsetProperty('p', tagsSchema),
        {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toBeUndefined()
      expect(await liveFieldRowsFor(TAGS_FIELD_ID)('p')).toEqual([])
    })

    it('a member repeated in the value is a repeated sibling', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', bagSchema, [2, 2, 3, 5, 5]),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', BAG_FIELD_ID)).toEqual(['2', '2', '3', '5', '5'])
      expect((await bagOf('p')).bag).toEqual([2, 2, 3, 5, 5])
    })

    it('dropping ONE of two equal members leaves the other', async () => {
      // The reconciler matches members to rows one-for-one, so the row a
      // shortened list no longer asks for is the surplus one — not both, and
      // not the wrong one.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', bagSchema, [2, 2, 3]),
        {scope: ChangeScope.BlockDefault})
      const before = await memberRows('p', BAG_FIELD_ID)

      await repo.tx(tx => tx.setProperty('p', bagSchema, [2, 3]),
        {scope: ChangeScope.BlockDefault})

      const after = await memberRows('p', BAG_FIELD_ID)
      expect(after.map(m => m.content)).toEqual(['2', '3'])
      expect(after.map(m => m.id)).toEqual([before[0]!.id, before[2]!.id])
      expect((await bagOf('p')).bag).toEqual([2, 3])
    })
  })

  describe('project: the siblings ARE the list', () => {
    it('editing one member re-projects only that position', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', TAGS_FIELD_ID)

      await repo.tx(tx => tx.update(members[1]!.id, {content: 'BETA'}),
        {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).tags).toEqual(['alpha', 'BETA'])
    })

    it('deleting one member drops it from the list and keeps the rest', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta', 'gamma']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', TAGS_FIELD_ID)

      await repo.tx(tx => tx.delete(members[1]!.id), {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).tags).toEqual(['alpha', 'gamma'])
    })

    it('adding a member is creating a sibling — no property API involved', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)

      const omegaKey = await appendKey(field.id)
      await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: field.id, content: 'omega', orderKey: omegaKey,
      }), {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).tags).toEqual(['alpha', 'omega'])
    })

    it('reordering the siblings reorders the list', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta', 'gamma']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      const members = await memberRows('p', TAGS_FIELD_ID)

      // Move the last member to the front.
      const front = keysBetween(null, members[0]!.order_key, 1)[0]!
      await repo.tx(tx => tx.move(members[2]!.id, {parentId: field.id, orderKey: front}),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['gamma', 'alpha', 'beta'])
      expect((await bagOf('p')).tags).toEqual(['gamma', 'alpha', 'beta'])
    })

    it('an unparseable MEMBER drops only itself', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['mary-id', 'john-id']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', PEOPLE_FIELD_ID)

      // Prose typed into a ref member — the shape the design refuses to
      // coerce. The row keeps its text and stays fixable in the tree.
      await repo.tx(tx => tx.update(members[0]!.id, {content: 'lunch with Mary'}),
        {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).people).toEqual(['john-id'])
      expect(await memberContents('p', PEOPLE_FIELD_ID))
        .toEqual(['lunch with Mary', '((john-id))'])
    })

    it('every member unparseable reads as an empty list, rows intact', async () => {
      // The field row is still there, so the property is still SET — it just
      // has no readable member. The rows keep their text and stay fixable.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['mary-id']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', PEOPLE_FIELD_ID)

      await repo.tx(tx => tx.update(members[0]!.id, {content: 'not a reference'}),
        {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).people).toEqual([])
      expect(await memberContents('p', PEOPLE_FIELD_ID)).toEqual(['not a reference'])
    })

    it('deleting the last member row unsets the key', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['solo']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      const members = await memberRows('p', TAGS_FIELD_ID)

      // The MEMBER goes, not the field row: the property is still set, and now
      // explicitly empty.
      await repo.tx(tx => tx.delete(members[0]!.id), {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual([])

      // The FIELD ROW going is what unsets it.
      await repo.tx(tx => tx.delete(field.id), {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toBeUndefined()
    })

    it('retargeting ONE refList member follows into the cell, at its position', async () => {
      // The concrete payoff of `((id))` members over JSON ids: reference
      // maintenance (merge retarget, rename) rewrites the span inside the
      // member row, and the cell follows. A JSON array of bare ids is out of
      // its reach entirely.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['a-id', 'b-id', 'c-id']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', PEOPLE_FIELD_ID)

      await repo.tx(tx => tx.update(members[1]!.id, {content: '((b-merged))'}),
        {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).people).toEqual(['a-id', 'b-merged', 'c-id'])
      expect((await memberRows('p', PEOPLE_FIELD_ID))[1]!.reference_target_id)
        .toBe('b-merged')
    })

    it('two siblings with the same text are two members, conflict left visible', async () => {
      // What two devices concurrently writing overlapping lists arrives as.
      // The duplicate is NOT collapsed: the user resolves it by deleting a
      // row, which is what the scalar rule does with a divergent peer rather
      // than silently choosing one.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)

      const twinKey = await appendKey(field.id)
      await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: field.id, content: 'alpha', orderKey: twinKey,
      }), {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual(['alpha', 'alpha'])

      // ...and resolving it is an ordinary block delete.
      const members = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.delete(members[1]!.id), {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual(['alpha'])
    })
  })

  describe('the cell write is authoritative for the members it names', () => {
    it('re-setting a list to a subset removes the dropped members', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta', 'gamma']),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['alpha'])
      expect((await bagOf('p')).tags).toEqual(['alpha'])
    })

    it('a member keeps its ROW IDENTITY across a reorder through the cell', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta']),
        {scope: ChangeScope.BlockDefault})
      const before = await memberRows('p', TAGS_FIELD_ID)
      // A comment under a member — ordinary user content hanging off the row.
      const commentKey = await appendKey(before[0]!.id)
      await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: before[0]!.id, content: 'why alpha',
        orderKey: commentKey,
      }), {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['beta', 'alpha']),
        {scope: ChangeScope.BlockDefault})

      const after = await memberRows('p', TAGS_FIELD_ID)
      expect(after.map(m => m.content)).toEqual(['beta', 'alpha'])
      // The SAME rows, permuted — not two rows rewritten in place, which
      // would have left the comment under 'beta'.
      expect(after.map(m => m.id)).toEqual([before[1]!.id, before[0]!.id])
      expect((await childrenRows(before[0]!.id)).map(c => c.content)).toEqual(['why alpha'])
    })

    it('writing the same list again writes nothing', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta']),
        {scope: ChangeScope.BlockDefault})
      const before = await memberRows('p', TAGS_FIELD_ID)

      await repo.tx(tx => tx.update('p', {properties: {tags: ['alpha', 'beta']}}),
        {scope: ChangeScope.BlockDefault})

      const after = await memberRows('p', TAGS_FIELD_ID)
      expect(after.map(m => ({id: m.id, content: m.content})))
        .toEqual(before.map(m => ({id: m.id, content: m.content})))
    })

    it('a raw cell write materializes members, replacing a legacy JSON-text child', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      // The shape a pre-km-h1hy build wrote: the whole list as JSON in ONE
      // child. It is NOT specially decoded — at member grain it is one
      // string member, and no heuristic can tell it from a member whose text
      // happens to look like JSON (`["a","b"]` is a legal string). Nothing
      // in production holds one: no workspace was flipped before this
      // landed, which is the reason the ambiguity costs nothing.
      const legacyKey = await appendKey(field.id)
      const legacy = await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: field.id, orderKey: legacyKey,
        content: JSON.stringify(['beta', 'gamma']),
      }), {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual(['alpha', '["beta","gamma"]'])

      // The next cell write heals it: the legacy child matches no member and
      // is reaped, and the members it stood for become real siblings.
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta', 'gamma']),
        {scope: ChangeScope.BlockDefault})
      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['alpha', 'beta', 'gamma'])
      expect(await memberRows('p', TAGS_FIELD_ID)).not.toContainEqual(
        expect.objectContaining({id: legacy}))
    })
  })

  describe('degenerate inputs the reconciler has to survive', () => {
    it('collapses a duplicate field row BEFORE reconciling, so a removal sticks', async () => {
      // A synced conflict can leave two field rows for one property. Collapsing
      // after the reconcile relocates the duplicate's members under the
      // survivor where nothing has reaped them, and the projection aggregates
      // them straight back — the removal silently does not stick.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']),
        {scope: ChangeScope.BlockDefault})
      const dupKey = await appendKey('p')
      const dupId = await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: 'p', orderKey: dupKey,
        content: propertyFieldContent(TAGS_FIELD_ID),
        referenceTargetId: TAGS_FIELD_ID, isFieldForm: true,
      }), {scope: ChangeScope.BlockDefault})
      const memberKey = keysBetween(null, null, 1)[0]!
      await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: dupId, orderKey: memberKey, content: 'c',
      }), {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual(['a', 'b', 'c'])

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a'])
      expect((await bagOf('p')).tags).toEqual(['a'])
    })

    it('survives a sibling whose order key the generator cannot parse', async () => {
      // `tx.create` validates no order key and the design invites hand-made
      // sibling rows into the value set, so a member can carry `zzz`. The key
      // generator REFUSES such an anchor, and it sits on the ordinary
      // add-a-member path — so without a fallback one such row makes every
      // growth write to that property throw out of the processor and roll the
      // user's whole transaction back, for as long as the row exists.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: field.id, orderKey: 'zzz', content: 'stray',
      }), {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta']),
        {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).tags).toEqual(['alpha', 'beta'])
    })

    it('gives members distinct slots when existing rows share an order key', async () => {
      // Synced or imported rows can tie. A tie cannot express an order at all,
      // so the reorder completes and then projects back the old way.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']),
        {scope: ChangeScope.BlockDefault})
      const rows = await memberRows('p', TAGS_FIELD_ID)
      await sharedDb.db.execute('UPDATE blocks SET order_key = ? WHERE id = ?',
        [rows[0]!.order_key, rows[1]!.id])

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['b', 'a']),
        {scope: ChangeScope.BlockDefault})

      const after = await memberRows('p', TAGS_FIELD_ID)
      expect(after.map(m => m.content)).toEqual(['b', 'a'])
      expect(new Set(after.map(m => m.order_key)).size).toBe(2)
      expect((await bagOf('p')).tags).toEqual(['b', 'a'])
    })

    it('matches a member by VALUE, so a hand-spelled row keeps its identity', async () => {
      // ` 1 ` and `1` project to the same member. Matching on raw text instead
      // would reap the row the person edited, and its comment with it, to mint
      // a replacement for a value that never changed.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', bagSchema, [1, 2]),
        {scope: ChangeScope.BlockDefault})
      const before = await memberRows('p', BAG_FIELD_ID)
      await repo.tx(tx => tx.update(before[0]!.id, {content: ' 1 '}),
        {scope: ChangeScope.BlockDefault})
      const noteKey = await appendKey(before[0]!.id)
      await repo.tx(tx => tx.create({
        workspaceId: WS, parentId: before[0]!.id, orderKey: noteKey, content: 'why 1',
      }), {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.setProperty('p', bagSchema, [2, 1]),
        {scope: ChangeScope.BlockDefault})

      const after = await memberRows('p', BAG_FIELD_ID)
      expect(after.map(m => m.id)).toEqual([before[1]!.id, before[0]!.id])
      // Its own spelling survives too — the row matched by value, so there is
      // nothing to canonicalize and no reason to edit a person's text.
      expect(after[1]!.content).toBe(' 1 ')
      expect((await childrenRows(before[0]!.id)).filter(c => c.deleted === 0)
        .map(c => c.content)).toEqual(['why 1'])
    })

    it('stores an undefined member as null, the same as the cell would', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')

      await repo.tx(tx => tx.setProperty('p', bagSchema, [undefined, 'x']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', BAG_FIELD_ID)).toEqual(['null', '"x"'])
      expect((await bagOf('p')).bag).toEqual([null, 'x'])
    })

    it('stores a HOLE as null too — a sparse slot is the same absence', async () => {
      // `[, 'x']` is not `[undefined, 'x']` to `Array.prototype.map`, which
      // skips holes without calling its callback — so the normalization above
      // it never ran and the member reached the child create as `undefined`,
      // landing as empty content the projection cannot read. The cell says
      // `[null, 'x']` either way (JSON has no hole), so the two spellings have
      // to store the same thing.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')

      // eslint-disable-next-line no-sparse-arrays -- the case under test
      await repo.tx(tx => tx.setProperty('p', bagSchema, [, 'x']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', BAG_FIELD_ID)).toEqual(['null', '"x"'])
      expect((await bagOf('p')).bag).toEqual([null, 'x'])
    })

    it('an unparseable member survives an unrelated write to the same property', async () => {
      // It is not a member the cell removed — it is one the cell never held,
      // because the projection could not read it. Reaping it on the next write
      // deletes a row the user still has to repair, and its sub-children too.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['a-id', 'b-id']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', PEOPLE_FIELD_ID)
      await repo.tx(tx => tx.update(members[1]!.id, {content: 'Marry'}),
        {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).people).toEqual(['a-id'])

      // An unrelated growth write to the same property.
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['a-id', 'c-id']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', PEOPLE_FIELD_ID))
        .toContain('Marry')
    })

    it('refuses a list member whose content cannot be read back', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')

      await expect(
        repo.tx(tx => tx.setProperty('p', peopleSchema, ['mary-id', '']),
          {scope: ChangeScope.BlockDefault}),
      ).rejects.toThrow(/reads back/)

      expect((await bagOf('p')).people).toBeUndefined()
    })
  })

  describe('conflicts between two field rows for one property', () => {
    /** A second field row for the same fieldId, carrying `members` — the shape
     *  two offline devices leave when each materializes a property that had no
     *  field row yet. Raw, because sync-apply never passes through `repo.tx`. */
    const addDuplicateFieldRow = async (
      repo: Repo, owner: string, fieldId: string, members: readonly string[],
    ): Promise<void> => {
      const dupKey = await appendKey(owner)
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, reference_target_id, is_field_form, deleted,
           created_at, updated_at, user_updated_at, created_by, updated_by)
         VALUES ('dupfield', ?, ?, ?, ?, '{}', ?, 1, 0, 1, 1, 1, 'user-1', 'user-1')`,
        [WS, owner, dupKey, propertyFieldContent(fieldId), fieldId],
      )
      for (const i of members.keys()) {
        await sharedDb.db.execute(
          `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
             properties_json, deleted, created_at, updated_at, user_updated_at,
             created_by, updated_by)
           VALUES (?, ?, 'dupfield', ?, 'placeholder', '{}', 0, 1, 1, 1, 'user-1', 'user-1')`,
          [`dupmember-${i}`, WS, `a${i}`],
        )
      }
      // Through the tx layer, so the write is a REAL content change and the
      // projection actually re-runs over the arrived rows. Writing the final
      // text raw would leave the cell untouched and the test passing on the
      // value it already had.
      await repo.tx(async tx => {
        for (const [i, member] of members.entries()) {
          await tx.update(`dupmember-${i}`, {content: member})
        }
      }, {scope: ChangeScope.BlockDefault})
    }

    it('a duplicate field row holding the SAME members does not double the list', async () => {
      // The projection aggregates ACROSS field rows, and the collapse FOLDS an
      // equal member rather than making it a peer — so concatenating predicts a
      // list the collapse will never build. One value materialized twice is one
      // value.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta']),
        {scope: ChangeScope.BlockDefault})

      await addDuplicateFieldRow(repo, 'p', TAGS_FIELD_ID, ['alpha', 'beta'])

      expect((await bagOf('p')).tags).toEqual(['alpha', 'beta'])
    })

    it('a duplicate field row holding DIVERGENT members still unions', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})

      await addDuplicateFieldRow(repo, 'p', TAGS_FIELD_ID, ['gamma'])

      expect((await bagOf('p')).tags).toEqual(['alpha', 'gamma'])
    })

    // A reference member is matched by the target stamped on its row, which
    // describes the text from before this tx until DERIVE runs.
    it('a member retyped to an unresolved link is not folded as the reference it was', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await createBlock(repo, 'person')
      await repo.tx(tx => tx.setProperty('p', peopleSchema, ['person']), {scope: ChangeScope.BlockDefault})
      await addDuplicateFieldRow(repo, 'p', PEOPLE_FIELD_ID, ['((person))'])

      await repo.tx(async tx => {
        await tx.update('dupmember-0', {content: '[[Nobody Yet]]'})
        await tx.setProperty('p', peopleSchema, ['person'])
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', PEOPLE_FIELD_ID)).toContain('[[Nobody Yet]]')
    })
  })

  describe('round eleven', () => {
    /** One extra member row under an EXISTING field row, raw — the shape a
     *  synced arrival has, which never passes through `repo.tx` and so leaves
     *  the owner's cell stale until PROJECT next runs. */
    const addArrivedMember = async (
      fieldRowId: string, id: string, content: string,
    ): Promise<void> => {
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, deleted, created_at, updated_at, user_updated_at,
           created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, '{}', 0, 1, 1, 1, 'user-1', 'user-1')`,
        [id, WS, fieldRowId, await appendKey(fieldRowId), content],
      )
    }

    /** A SECOND field row for the same definition, carrying `members` — what two
     *  offline devices materializing one value leave behind. Raw, then the
     *  members' content is written through the tx layer so the projection
     *  actually re-runs over them. */
    const addSecondFieldRow = async (
      repo: Repo, owner: string, fieldId: string, members: readonly string[],
    ): Promise<void> => {
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, reference_target_id, is_field_form, deleted,
           created_at, updated_at, user_updated_at, created_by, updated_by)
         VALUES ('r11-dupfield', ?, ?, ?, ?, '{}', ?, 1, 0, 1, 1, 1, 'user-1', 'user-1')`,
        [WS, owner, await appendKey(owner), propertyFieldContent(fieldId), fieldId],
      )
      for (const i of members.keys()) {
        await sharedDb.db.execute(
          `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
             properties_json, deleted, created_at, updated_at, user_updated_at,
             created_by, updated_by)
           VALUES (?, ?, 'r11-dupfield', ?, 'placeholder', '{}', 0, 1, 1, 1, 'user-1', 'user-1')`,
          [`r11-dupmember-${i}`, WS, `a${i}`],
        )
      }
      await repo.tx(async tx => {
        for (const [i, member] of members.entries()) {
          await tx.update(`r11-dupmember-${i}`, {content: member})
        }
      }, {scope: ChangeScope.BlockDefault})
    }

    it('a merge keeps a synced member the source cell had not projected yet', async () => {
      // A merge RELOCATES and never reaps — but it builds the target bag from
      // the SOURCE CELL, and MATERIALIZE runs before PROJECT, so a member that
      // arrived under the source and has not reprojected yet reads as surplus
      // against that stale cell and is tombstoned. The merge never observed it.
      const repo = await setupWithLists()
      await createBlock(repo, 'into')
      await createBlock(repo, 'from')
      await repo.tx(tx => tx.setProperty('from', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      const fromField = await fieldRowFor('from', TAGS_FIELD_ID)
      await addArrivedMember(fromField.id, 'arrived-beta', 'beta')

      await repo.tx(async tx => {
        const into = await tx.get('into')
        const from = await tx.get('from')
        await mergeBlocksInTx(tx, {into: into!, from: from!})
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents('into', TAGS_FIELD_ID)).toEqual(['alpha', 'beta'])
      expect((await bagOf('into')).tags).toEqual(['alpha', 'beta'])
    })

    it('a duplicate field row keeps its OWN repeated member', async () => {
      // Multiplicity is kept WITHIN a field row — including a field row that is
      // not the first. Folding the second `beta` here is the cross-row rule
      // reaching inside one row, where two equal rows are two members.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      await addSecondFieldRow(repo, 'p', TAGS_FIELD_ID, ['beta', 'beta'])

      expect((await bagOf('p')).tags).toEqual(['alpha', 'beta', 'beta'])

      // And it SURVIVES the collapse. A write to the property runs MATERIALIZE,
      // which folds the two field rows into one before reconciling — so if the
      // collapse folded equal members the way the projection used to, the list
      // would quietly shorten on the next touch and the cell above would have
      // been a value nothing could reproduce.
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta', 'beta', 'gamma']),
        {scope: ChangeScope.BlockDefault})

      expect((await bagOf('p')).tags).toEqual(['alpha', 'beta', 'beta', 'gamma'])
      expect(await memberContents('p', TAGS_FIELD_ID))
        .toEqual(['alpha', 'beta', 'beta', 'gamma'])
    })

    it('refuses a null member a string member codec would read back as empty', async () => {
      // A hole normalizes to `null`, which the string member codec renders as
      // EMPTY content and reads back as `''` — so the cell would say `[null]`
      // while the child says `''`. Every member has to read back as itself.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')

      await expect(repo.tx(
        // eslint-disable-next-line no-sparse-arrays -- the case under test
        tx => tx.setProperty('p', tagsSchema, [, 'x'] as unknown as string[]),
        {scope: ChangeScope.BlockDefault},
      )).rejects.toThrow()
    })
  })

  describe('a whole-list write removes only members the cell held (#1710)', () => {
    /** Rows the owner's cell does not hold yet, written raw: a sync arrival
     *  never passes through `repo.tx`, so nothing projects them into the cell
     *  before the next local write. */
    const insertRaw = async (rows: ReadonlyArray<{
      id: string, parentId: string, content: string, fieldId?: string
    }>): Promise<void> => {
      for (const row of rows) {
        await sharedDb.db.execute(
          `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
             properties_json, reference_target_id, is_field_form, deleted,
             created_at, updated_at, user_updated_at, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 0, 1, 1, 1, 'user-2', 'user-2')`,
          [row.id, WS, row.parentId, await appendKey(row.parentId), row.content,
            row.fieldId ?? null, row.fieldId ? 1 : 0],
        )
      }
    }

    const liveContents = async (parentId: string): Promise<string[]> =>
      (await childrenRows(parentId)).filter(row => row.deleted === 0).map(row => row.content)

    it('an updater built from a lagging cell keeps the member it never saw, and its note', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await insertRaw([
        {id: 'arrived', parentId: field.id, content: 'arrived'},
        {id: 'arrived-note', parentId: 'arrived', content: 'why arrived'},
      ])
      expect((await bagOf('p')).tags).toEqual(['a'])

      await repo.tx(tx => tx.setProperty('p', tagsSchema, current => [...current ?? [], 'new']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'arrived', 'new'])
      expect(await liveContents('arrived')).toEqual(['why arrived'])
      expect((await bagOf('p')).tags).toEqual(['a', 'arrived', 'new'])
    })

    it('a raw cell write built from a lagging cell keeps the member it never saw', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await insertRaw([{id: 'arrived', parentId: field.id, content: 'arrived'}])

      await repo.tx(tx => tx.update('p', {properties: {tags: ['a', 'new']}}),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'arrived', 'new'])
      expect((await bagOf('p')).tags).toEqual(['a', 'arrived', 'new'])
    })

    it('two field rows with the cell key unset keep both members through a write', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await insertRaw([
        {id: 'field-one', parentId: 'p', content: propertyFieldContent(TAGS_FIELD_ID), fieldId: TAGS_FIELD_ID},
        {id: 'field-two', parentId: 'p', content: propertyFieldContent(TAGS_FIELD_ID), fieldId: TAGS_FIELD_ID},
        {id: 'one', parentId: 'field-one', content: 'one'},
        {id: 'two', parentId: 'field-two', content: 'two'},
        {id: 'two-note', parentId: 'two', content: 'why two'},
      ])
      expect((await bagOf('p')).tags).toBeUndefined()

      await repo.tx(tx => tx.setProperty('p', tagsSchema, current => [...current ?? [], 'new']),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['one', 'two', 'new'])
      expect(await liveContents('two')).toEqual(['why two'])
      expect((await bagOf('p')).tags).toEqual(['one', 'two', 'new'])
    })

    it('a member the cell held is still removed beside one it did not', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await insertRaw([{id: 'arrived', parentId: field.id, content: 'arrived'}])

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'arrived'])
      expect((await bagOf('p')).tags).toEqual(['a', 'arrived'])
    })

    it('a write that removes no row still folds a member the cell never saw', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await insertRaw([{id: 'arrived', parentId: field.id, content: 'arrived'}])

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'arrived'])
      expect((await bagOf('p')).tags).toEqual(['a', 'arrived'])
    })

    it('emptying a list whose held member was edited by a peer folds the edited row', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      const [member] = (await childrenRows(field.id)).filter(row => row.deleted === 0)
      // A peer's content edit, arriving without the owner's cell.
      await sharedDb.db.writeTransaction(tx => tx.execute(
        'UPDATE blocks SET content = ?, updated_at = updated_at + 1 WHERE id = ?', ['edited', member!.id]))

      await repo.tx(tx => tx.setProperty('p', tagsSchema, []), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['edited'])
      expect((await bagOf('p')).tags).toEqual(['edited'])
    })

    it('an unseen copy of a member the cell holds once is not folded away', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await insertRaw([{id: 'arrived', parentId: field.id, content: 'a'}])

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'new']), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'a', 'new'])
    })

    // Each writer removes against the bag IT replaced, so a later write in the
    // same tx can remove what an earlier one added.
    it.each([
      ['setProperty', (tx: Tx, tags: string[]) => tx.setProperty('p', tagsSchema, tags)],
      ['update', (tx: Tx, tags: string[]) => tx.update('p', {properties: {tags}})],
    ] as const)('%s removes a member an earlier write in the same tx added', async (_, write) => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')

      await repo.tx(async tx => {
        await write(tx, ['a', 'b'])
        await write(tx, ['a'])
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a'])
      expect((await bagOf('p')).tags).toEqual(['a'])
    })

    // Sync-apply skips the parent-liveness trigger, so a peer's rows can sit
    // live under a tombstoned owner; a write that revives the owner reconciles
    // against them and the bag the owner died with.
    it.each([
      ['a restore with a properties patch', (tx: Tx) => tx.restore('p', {properties: {tags: ['a']}})],
      ['setProperty calls on the restored owner', async (tx: Tx) => {
        await tx.restore('p')
        await tx.setProperty('p', tagsSchema, ['a', 'x'])
        await tx.setProperty('p', tagsSchema, ['a'])
      }],
    ] as const)('%s removes what the dead cell held and keeps an arrival', async (_, write) => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      const members = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})
      await sharedDb.db.writeTransaction(tx => tx.execute(
        `UPDATE blocks SET deleted = 0 WHERE id IN (?, ?, ?)`, [field.id, ...members.map(row => row.id)],
      ))
      await insertRaw([{id: 'arrived', parentId: field.id, content: 'arrived'}])

      await repo.tx(write, {scope: ChangeScope.BlockDefault})

      expect(await liveContents(field.id)).toEqual(['a', 'arrived'])
      expect((await bagOf('p')).tags).toEqual(['a', 'arrived'])
    })

    it('an additive reconcile removes nothing, whatever the previous value held', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)

      await repo.tx(tx => reconcileFieldValueChildren(tx, {id: field.id, workspaceId: WS}, tagsSchema, ['a'], {previous: ['a', 'b'], additive: true}),
        {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'b'])
    })

    it('setProperties naming one key twice removes against its old value once', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await insertRaw([
        {id: 'arrived', parentId: field.id, content: 'b'},
        {id: 'arrived-note', parentId: 'arrived', content: 'why arrived'},
      ])
      await repo.tx(tx => tx.setProperties('p', {set: [propertyValue(tagsSchema, ['a']), propertyValue(tagsSchema, ['a'])]}),
        {scope: ChangeScope.BlockDefault})
      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a', 'b'])
    })

    it('a write on a restored owner and the revival pass remove once between them', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']), {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      const members = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})
      await sharedDb.db.writeTransaction(tx => tx.execute(
        `UPDATE blocks SET deleted = 0 WHERE id IN (?, ?, ?)`, [field.id, ...members.map(row => row.id)],
      ))
      await insertRaw([
        {id: 'arrived', parentId: field.id, content: 'b'},
        {id: 'arrived-note', parentId: 'arrived', content: 'why arrived'},
      ])
      await repo.tx(async tx => {
        await tx.restore('p')
        await tx.setProperty('p', tagsSchema, ['a'])
      }, {scope: ChangeScope.BlockDefault})
      expect(await liveContents(field.id)).toEqual(['a', 'b'])
    })

    it('a write over a cell value that does not decode replaces it', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await sharedDb.db.writeTransaction(tx => tx.execute(
        'UPDATE blocks SET properties_json = ? WHERE id = ?', [JSON.stringify({tags: 'not a list'}), 'p'],
      ))

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a'])
      expect((await bagOf('p')).tags).toEqual(['a'])
    })
  })

  describe('a caller that did not observe intent may not reap a member', () => {
    it('restoring a list brings its members back in their own rows', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'dropped', 'b', 'a']),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b', 'a']),
        {scope: ChangeScope.BlockDefault})
      const members = await memberRows('p', TAGS_FIELD_ID)

      await repo.mutate.delete({id: 'p'})
      await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

      expect((await memberRows('p', TAGS_FIELD_ID)).map(row => row.id)).toEqual(members.map(row => row.id))
      expect((await bagOf('p')).tags).toEqual(['a', 'b', 'a'])
    })

    it('a member removed and added again comes back in the row it had last', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      for (const tags of [['a'], [], ['a']]) {
        await repo.tx(tx => tx.setProperty('p', tagsSchema, tags), {scope: ChangeScope.BlockDefault})
      }
      const members = await memberRows('p', TAGS_FIELD_ID)
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      expect((await childrenRows(field.id)).length, 'the removed row is still there, deleted').toBe(2)
      await repo.mutate.delete({id: 'p'})
      await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

      expect((await memberRows('p', TAGS_FIELD_ID)).map(row => row.id)).toEqual(members.map(row => row.id))
    })

    it('a list written while its owner is restored keeps the rows of the members it still has', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'b']), {scope: ChangeScope.BlockDefault})
      const [, b] = await memberRows('p', TAGS_FIELD_ID)
      await repo.mutate.delete({id: 'p'})

      await repo.tx(async tx => {
        await tx.restore('p')
        await tx.setProperty('p', tagsSchema, ['new', 'b'])
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['new', 'b'])
      expect((await memberRows('p', TAGS_FIELD_ID))[1]!.id).toBe(b!.id)
    })

    it('restoring an EMPTY list does not resurrect the member that emptied it', async () => {
      // An explicitly empty list leaves exactly one tombstoned value under a
      // live field row — the member the user deleted. That is the one count at
      // which the scalar revival rule matches for a list, and taking it undoes
      // the deletion; `additive` then stops the reconciler undoing that.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty('p', tagsSchema, []),
        {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual([])

      await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual([])
      expect((await bagOf('p')).tags).toEqual([])
    })

    it('keeps an arrived member that DUPLICATES one already there', async () => {
      // `additive` has to govern folding too, not just deletion: a fold
      // takes the row away just the same, and multiplicity is part of a list's
      // value, so collapsing an unobserved arrival onto its twin shortens the
      // list exactly as reaping it would.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})

      const arrivedKey = await appendKey(field.id)
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, deleted, created_at, updated_at, user_updated_at,
           created_by, updated_by)
         VALUES ('twin', ?, ?, ?, 'alpha', '{}', 0, 1, 1, 1, 'user-1', 'user-1')`,
        [WS, field.id, arrivedKey],
      )

      await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['alpha', 'alpha'])
    })

    it('folding a repeated member folds its own properties into the survivor', async () => {
      // §9 flat recognition: a member row owns properties like any block. When
      // a shortened list folds an equal member into its survivor, the folded
      // member's field rows join the survivor's — a second field row for one
      // property on the survivor would be a duplicate the fold itself made.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'a']),
        {scope: ChangeScope.BlockDefault})
      const [keep, fold] = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.setProperty(keep!.id, tagsSchema, ['x']), {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty(fold!.id, tagsSchema, ['y']), {scope: ChangeScope.BlockDefault})
      const [keepField] = await liveFieldRowsFor(TAGS_FIELD_ID)(keep!.id)

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['a'])
      // ONE field row on the survivor — its own — holding both members.
      expect((await liveFieldRowsFor(TAGS_FIELD_ID)(keep!.id)).map(row => row.id)).toEqual([keepField!.id])
      expect(await memberContents(keep!.id, TAGS_FIELD_ID)).toEqual(['x', 'y'])
      expect((await bagOf(keep!.id))[tagsSchema.name]).toEqual(['x', 'y'])
    })

    it('a same-tx cell write on the survivor does not drop a property the fold moved in', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'a']),
        {scope: ChangeScope.BlockDefault})
      const [keep, fold] = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.setProperty(fold!.id, tagsSchema, ['y']), {scope: ChangeScope.BlockDefault})

      await repo.tx(async tx => {
        await tx.setProperty('p', tagsSchema, ['a'])
        const survivor = (await tx.get(keep!.id))!
        expect(survivor.properties[tagsSchema.name]).toBeUndefined()
        await tx.update(keep!.id, {properties: {...survivor.properties, [tagsSchema.name]: ['z']}})
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents(keep!.id, TAGS_FIELD_ID)).toEqual(['y', 'z'])
      expect((await bagOf(keep!.id))[tagsSchema.name]).toEqual(['y', 'z'])
    })

    it('folding a member that owns two field rows for one property leaves the survivor one', async () => {
      // The survivor gains each row the fold moves over, so the folded member's
      // second field row for a property folds into the first rather than
      // landing beside it as a duplicate the fold made.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'a']),
        {scope: ChangeScope.BlockDefault})
      const [keep, fold] = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.setProperty(fold!.id, tagsSchema, ['y']), {scope: ChangeScope.BlockDefault})
      const twinKey = await appendKey(fold!.id)
      await repo.tx(async tx => {
        await tx.create({
          id: 'twin-field', workspaceId: WS, parentId: fold!.id, orderKey: twinKey,
          content: propertyFieldContent(TAGS_FIELD_ID),
        })
        await tx.create({
          id: 'twin-value', workspaceId: WS, parentId: 'twin-field', orderKey: keyAtStart(), content: 'z',
        })
      }, {scope: ChangeScope.BlockDefault})
      expect(await liveFieldRowsFor(TAGS_FIELD_ID)(fold!.id)).toHaveLength(2)

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      expect([...await memberContents(keep!.id, TAGS_FIELD_ID)].sort()).toEqual(['y', 'z'])
    })

    it('folding a repeated member folds field rows of a seed whose block is deleted', async () => {
      // A seed's declaration resolves its fieldId with or without the block,
      // so these are still field rows at commit — declining the fold would
      // leave the survivor two of them for one property.
      const repo = await setupWithLists()
      const aliasFieldId = propertyDefinitionBlockId(WS, aliasesProp.seedKey)
      await repo.tx(tx => tx.create({
        id: aliasFieldId, workspaceId: WS, parentId: null, orderKey: 'zz', content: 'alias',
      }), {scope: ChangeScope.Automation})
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'a']),
        {scope: ChangeScope.BlockDefault})
      const [keep, fold] = await memberRows('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.setProperty(keep!.id, aliasesProp, ['k']), {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty(fold!.id, aliasesProp, ['f']), {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.delete(aliasFieldId), {scope: ChangeScope.Automation})
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      expect(await liveFieldRowsFor(aliasFieldId)(keep!.id)).toHaveLength(1)
    })

    it('folding a repeated member keeps the marked rows no definition resolves', async () => {
      // A `::` row whose target resolves to no definition is not a field row
      // (§9 condition 3) — two of them sharing a target are two user blocks,
      // and folding one into the other would tombstone one of them.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a', 'a']),
        {scope: ChangeScope.BlockDefault})
      const [keep, fold] = await memberRows('p', TAGS_FIELD_ID)
      const unresolved = propertyFieldContent('field-nobody-defines')
      await repo.tx(async tx => {
        await tx.create({id: 'keep-note', workspaceId: WS, parentId: keep!.id, orderKey: 'a0', content: unresolved})
        await tx.create({id: 'fold-note', workspaceId: WS, parentId: fold!.id, orderKey: 'a0', content: unresolved})
      }, {scope: ChangeScope.BlockDefault})

      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['a']), {scope: ChangeScope.BlockDefault})

      const notes = await sharedDb.db.getAll<{id: string; parent_id: string; deleted: number}>(
        `SELECT id, parent_id, deleted FROM blocks WHERE id IN ('keep-note', 'fold-note') ORDER BY id`)
      expect(notes).toEqual([
        {id: 'fold-note', parent_id: keep!.id, deleted: 0},
        {id: 'keep-note', parent_id: keep!.id, deleted: 0},
      ])
    })

    it('keeps a twin that arrived under a DUPLICATE field row', async () => {
      // The collapse of duplicate field rows runs before the reconciler is
      // handed the policy, so it has to carry it too: folding a member on the
      // way past removes the occurrence the reconciler was meant to preserve,
      // and the reconciler never learns it existed.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha']),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})

      const dupKey = await appendKey('p')
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, reference_target_id, is_field_form, deleted,
           created_at, updated_at, user_updated_at, created_by, updated_by)
         VALUES ('dupfield', ?, 'p', ?, ?, '{}', ?, 1, 0, 1, 1, 1, 'user-1', 'user-1')`,
        [WS, dupKey, propertyFieldContent(TAGS_FIELD_ID), TAGS_FIELD_ID],
      )
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, deleted, created_at, updated_at, user_updated_at,
           created_by, updated_by)
         VALUES ('twin', ?, 'dupfield', 'a0', 'alpha', '{}', 0, 1, 1, 1, 'user-1', 'user-1')`,
        [WS],
      )

      await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID)).toEqual(['alpha', 'alpha'])
    })

    it('restoring the owner keeps a member that arrived while it was deleted', async () => {
      // Revival re-materializes names the tx never wrote, from a cell that can
      // be STALE against the children: sync-apply skips the parent-liveness
      // trigger, so a peer's member lands under a tombstoned field row. Reaping
      // it would be silent loss of a value this device never saw — and the
      // scalar path keeps the same arrival as a live divergent peer, so the
      // list path reaping it was an asymmetry, not a policy.
      const repo = await setupWithLists()
      await createBlock(repo, 'p')
      await repo.tx(tx => tx.setProperty('p', tagsSchema, ['alpha', 'beta']),
        {scope: ChangeScope.BlockDefault})
      const field = await fieldRowFor('p', TAGS_FIELD_ID)
      await repo.tx(tx => tx.delete('p'), {scope: ChangeScope.BlockDefault})

      // The arrival: raw, because sync-apply never passes through `repo.tx`.
      const arrivedKey = await appendKey(field.id)
      await sharedDb.db.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content,
           properties_json, deleted, created_at, updated_at, user_updated_at,
           created_by, updated_by)
         VALUES ('arrived', ?, ?, ?, 'gamma', '{}', 0, 1, 1, 1, 'user-1', 'user-1')`,
        [WS, field.id, arrivedKey],
      )

      await repo.tx(tx => tx.restore('p'), {scope: ChangeScope.BlockDefault})

      expect(await memberContents('p', TAGS_FIELD_ID))
        .toEqual(['alpha', 'beta', 'gamma'])
      // The cell lags the children until the next reprojection (§5's
      // pending-reprojection rule) — post-flip the children are the truth, and
      // touching any value row for the field heals it.
      await repo.tx(tx => tx.update('arrived', {content: 'gamma!'}),
        {scope: ChangeScope.BlockDefault})
      expect((await bagOf('p')).tags).toEqual(['alpha', 'beta', 'gamma!'])
    })
  })

  describe('merge unions two divergent sets (§5 merge policy)', () => {
    it('keeps two identically BROKEN members as two fixable rows', async () => {
      // Equal valid members may fold: the reconciler restores the multiplicity
      // from the cell. Two unparseable rows are not in any cell, so a fold
      // destroys one for good — they are two independently fixable blocks.
      const repo = await setupWithLists()
      await createBlock(repo, 'into')
      await createBlock(repo, 'from')
      await repo.tx(tx => tx.setProperty('into', peopleSchema, ['a-id']),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty('from', peopleSchema, ['b-id']),
        {scope: ChangeScope.BlockDefault})
      // Both edited to the SAME prose — the shape a person types into a ref.
      for (const owner of ['into', 'from']) {
        const member = (await memberRows(owner, PEOPLE_FIELD_ID))[0]!
        await repo.tx(tx => tx.update(member.id, {content: 'not a reference'}),
          {scope: ChangeScope.BlockDefault})
      }

      await repo.tx(async tx => {
        const into = await tx.get('into')
        const from = await tx.get('from')
        await mergeBlocksInTx(tx, {into: into!, from: from!})
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents('into', PEOPLE_FIELD_ID))
        .toEqual(['not a reference', 'not a reference'])
    })

    it('folds members that are EQUAL though spelled differently', async () => {
      // The cell merge dedupes by value, so the collapse has to compare the
      // same way. Comparing raw text moved both rows under the survivor, the
      // merged cell was already deduped so nothing reconciled them, and the
      // projection then published the member twice over it.
      const repo = await setupWithLists()
      await createBlock(repo, 'into')
      await createBlock(repo, 'from')
      await repo.tx(tx => tx.setProperty('into', bagSchema, [1]),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty('from', bagSchema, [1]),
        {scope: ChangeScope.BlockDefault})
      // Same value, different editable spelling — what a person types.
      const fromMember = (await memberRows('from', BAG_FIELD_ID))[0]!
      await repo.tx(tx => tx.update(fromMember.id, {content: ' 1 '}),
        {scope: ChangeScope.BlockDefault})

      await repo.tx(async tx => {
        const into = await tx.get('into')
        const from = await tx.get('from')
        await mergeBlocksInTx(tx, {into: into!, from: from!})
      }, {scope: ChangeScope.BlockDefault})

      expect((await bagOf('into')).bag).toEqual([1])
      expect(await memberContents('into', BAG_FIELD_ID)).toHaveLength(1)
    })

    it('folds the source field row and keeps every member once', async () => {
      const repo = await setupWithLists()
      await createBlock(repo, 'into')
      await createBlock(repo, 'from')
      await repo.tx(tx => tx.setProperty('into', tagsSchema, ['shared', 'mine']),
        {scope: ChangeScope.BlockDefault})
      await repo.tx(tx => tx.setProperty('from', tagsSchema, ['shared', 'theirs']),
        {scope: ChangeScope.BlockDefault})

      await repo.tx(async tx => {
        const into = await tx.get('into')
        const from = await tx.get('from')
        await mergeBlocksInTx(tx, {into: into!, from: from!})
      }, {scope: ChangeScope.BlockDefault})

      expect(await memberContents('into', TAGS_FIELD_ID))
        .toEqual(['shared', 'mine', 'theirs'])
      expect((await bagOf('into')).tags).toEqual(['shared', 'mine', 'theirs'])
    })
  })
})

describe('convertValueChildContent: which reading of a value child wins (#1055)', () => {
  // Direct, because the route decisions are pure: no workspace seed, no
  // processor round, and the exact respelled text rather than its effect.
  type PresetId = keyof typeof kernelValuePresetCoresById
  const schemaOf = (presetId: PresetId): AnyPropertySchema => {
    const core = kernelValuePresetCoresById[presetId]
    return {
      name: 'p',
      codec: core.build(core.defaultConfig as never),
      defaultValue: core.defaultValue,
      changeScope: ChangeScope.BlockDefault,
    } as AnyPropertySchema
  }
  const convert = (
    from: PresetId, to: PresetId, content: string,
  ): ValueChildConversion =>
    convertValueChildContent(schemaOf(from), schemaOf(to), content)

  it('carries the VALUE across a pure spelling disagreement, both directions', () => {
    expect(convert('string-list', 'list', 'x')).toEqual({outcome: 'converted', content: '"x"', encoded: 'x'})
    expect(convert('list', 'string-list', '"x"')).toEqual({outcome: 'converted', content: 'x', encoded: 'x'})
  })

  it('re-reads the TEXT where the target cannot hold the value', () => {
    // The round trip fails on a type change, which is what routes every
    // coercion here without an ordering rule of its own. Asserted on the
    // canonicalized content: carrying the value would have kept the spacing.
    expect(convert('string', 'number', ' 42 ')).toEqual({outcome: 'converted', content: '42', encoded: 42})
    expect(convert('string', 'boolean', ' true ')).toEqual({outcome: 'converted', content: 'true', encoded: true})
  })

  it('does NOT re-read the text for an IDENTITY target, which holds anything', () => {
    expect(convert('string', 'list', '42')).toEqual({outcome: 'converted', content: '"42"', encoded: '42'})
    expect(convert('string', 'list', '[1,2]')).toEqual({outcome: 'converted', content: '"[1,2]"', encoded: '[1,2]'})
  })

  it('re-reads the text for a row the OLD codec cannot read', () => {
    // A decline that has nothing to do with the target: within ONE `number`
    // property re-typed to `list`, the readable row keeps its number while
    // this stale one is re-read as JSON.
    expect(convert('number', 'list', '[1,2]')).toEqual({outcome: 'converted', content: '[1,2]', encoded: [1, 2]})
  })

  it('resolves the authored named reference when changing text to ref', () => {
    expect(convertValueChildContent(schemaOf('string'), schemaOf('ref'), {
      content: '[[Page]]', referenceTargetId: 'page-target',
    })).toEqual({outcome: 'converted', content: '((page-target))', encoded: 'page-target'})
    expect(convert('string', 'ref', '[[Page]]')).toEqual({outcome: 'unreadable'})
    expect(convert('string', 'ref', 'Mary')).toEqual({outcome: 'unreadable'})
  })

  it('preserves named reference identity when changing ref to text or a list', () => {
    const row = {content: '[[Page]]', referenceTargetId: 'page-target'}
    expect(convertValueChildContent(schemaOf('ref'), schemaOf('string'), row))
      .toEqual({outcome: 'converted', content: 'page-target', encoded: 'page-target'})
    expect(convertValueChildContent(schemaOf('ref'), {...schemaOf('ref'), codec: codecs.refList()}, row))
      .toEqual({outcome: 'converted', content: '[[Page]]'})
  })

  it('treats the EMPTY spelling as a spelling', () => {
    // `''` is what `string` spells the empty string as, so a route that tested
    // the spelling for truthiness rather than for null would fall through to
    // the text route and keep the JSON `""` verbatim — #1055 again, at the one
    // value where it is invisible.
    expect(convert('list', 'string', '""')).toEqual({outcome: 'converted', content: '', encoded: ''})
  })

  it('keeps a bare `null` the OLD codec read as the literal word (#1030)', () => {
    // `null` is the unset SENTINEL to a codec that accepts it and the literal
    // word to one that does not. `string` rejects null, so the row held the
    // word and the value route carries it. Settled only where a spelling
    // holds: `list` -> `string` has none, and the text route decides it the
    // other way.
    expect(convert('string', 'list', 'null')).toEqual({outcome: 'converted', content: '"null"', encoded: 'null'})
  })
})

describe('machinery rows are born with the references the parse would recompute', () => {
  /** The prefill exists so `references.parseReferences` finds the row already
   *  correct and never opens its transaction. That only holds for references
   *  the plugin's INLINE scanner would itself produce, and that scanner is
   *  UUID-only — narrower than the whole-block grammar a field row is read
   *  with. Prefilling outside it writes a reference the recompute retracts. */
  const UUID_FIELD_ID = '33333333-3333-4333-8333-333333333333'
  const UUID_TARGET = '44444444-4444-4444-8444-444444444444'

  const uuidRefSchema = defineProperty<string>('uuidref', {
    codec: codecs.ref(),
    defaultValue: '',
    changeScope: ChangeScope.BlockDefault,
  })

  /** Core mints the rows; what a machinery span means is answered by whoever
   *  parses content in this configuration. The real contribution, so the test
   *  cannot agree with a prediction the plugin has since stopped making. */
  const withReferencesPlugin = (repo: Repo): void => {
    repo.setRuntimeContributions(
      contentReferencePrefillsFacet, 'references', [exactBlockRefPrefill],
    )
  }

  const setupUuidRef = async (
    {references = true}: {references?: boolean} = {},
  ): Promise<Repo> => {
    await seedWorkspace('children')
    const repo = setup()
    if (references) withReferencesPlugin(repo)
    registerDefinition(repo, 'test-uuidref-definition', UUID_FIELD_ID, uuidRefSchema)
    return repo
  }

  const valueChildOf = async (ownerId: string): Promise<ChildRow | undefined> => {
    const fields = (await childrenRows(ownerId)).filter(
      r => r.deleted === 0 && r.reference_target_id === UUID_FIELD_ID)
    if (fields.length === 0) return undefined
    return (await childrenRows(fields[0]!.id)).find(v => v.deleted === 0)
  }

  it('a field row and a ref value child both carry theirs at create', async () => {
    const repo = await setupUuidRef()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', uuidRefSchema, UUID_TARGET),
      {scope: ChangeScope.BlockDefault})

    const fields = (await childrenRows('p')).filter(
      r => r.deleted === 0 && r.reference_target_id === UUID_FIELD_ID)
    expect(await referencesOf(fields[0]!.id))
      .toEqual([{id: UUID_FIELD_ID, alias: UUID_FIELD_ID}])
    expect(await referencesOf((await valueChildOf('p'))!.id))
      .toEqual([{id: UUID_TARGET, alias: UUID_TARGET}])
  })

  it('carries none when nothing parses references, so the toggle still means off', async () => {
    // With References disabled there is no parser to hand an answer to, and
    // none to retract one either: a row born with a backlink here would keep
    // it through every later edit. Core therefore asks rather than derives,
    // and the answer with no contributor is "nothing".
    const repo = await setupUuidRef({references: false})
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', uuidRefSchema, UUID_TARGET),
      {scope: ChangeScope.BlockDefault})

    const fields = (await childrenRows('p')).filter(
      r => r.deleted === 0 && r.reference_target_id === UUID_FIELD_ID)
    // The LOCAL derived column is core's own and is stamped either way — it is
    // per-device, re-derived on arrival, and nothing about it is the plugin's.
    expect(fields[0]!.reference_target_id).toBe(UUID_FIELD_ID)
    expect(await referencesOf(fields[0]!.id)).toEqual([])
    expect(await referencesOf((await valueChildOf('p'))!.id)).toEqual([])
  })

  it('a ref value child whose target is NOT uuid-shaped is left to the parse', async () => {
    // A ref property accepts these — `((target-xyz))` is a legal stored value
    // and the whole-block reading calls it a blockRef — but the inline scanner
    // will not, so a prefill here is a reference nothing recomputes and the
    // plugin would strip it right back out.
    const repo = await setupUuidRef()
    await createBlock(repo, 'p')
    await repo.tx(tx => tx.setProperty('p', uuidRefSchema, 'target-xyz'),
      {scope: ChangeScope.BlockDefault})

    const value = await valueChildOf('p')
    expect(value?.content).toBe('((target-xyz))')
    expect(await referencesOf(value!.id)).toEqual([])
  })
})

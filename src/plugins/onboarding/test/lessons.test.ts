// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { turnIntoTable } from '@/plugins/tables/convert'
import { tablesDataExtension } from '@/plugins/tables/dataExtension'
import { COLUMN_TYPE } from '@/plugins/tables/schema'
import type { SubtreeRow } from '@/data/api'
import { typesProp } from '@/data/properties'
import { MAP_TYPE } from '@/plugins/geo/blockTypes'
import { SRS_SM25_TYPE } from '@/plugins/srs-rescheduling/schema'
import { TODO_TYPE } from '@/plugins/todo/schema'
import { RATING, STEPS, stepById, type StepId } from '../lessons'
import { TUTORIAL_TYPE_EXTENSIONS } from './tutorialTypeExtensions'

let db: TestDb
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => { await resetTestDb(db.db) })

describe('step checks', () => {
  it('take a table\'s own view and column blocks for nothing the learner wrote', async () => {
    const {repo} = createTestRepo({db: db.db, extensions: [...TUTORIAL_TYPE_EXTENSIONS, tablesDataExtension]})
    await repo.tx(async tx => {
      await tx.create({id: 'list', workspaceId: 'ws', parentId: null, orderKey: 'a0', content: 'My reading list'})
      for (const [i, book] of ['The Hobbit', 'Emma', 'Dune'].entries()) {
        await tx.create({id: `book-${i}`, workspaceId: 'ws', parentId: 'list', orderKey: `a${i}`, content: book})
      }
    }, {scope: ChangeScope.BlockDefault})
    await turnIntoTable(repo, 'list')
    const [column] = await repo.query.typedBlockIds({workspaceId: 'ws', types: [COLUMN_TYPE]}).load()
    await repo.mutate.setContent({id: column, content: 'A renamed heading'})
    const rows = await repo.query.subtree({id: 'list', propertyChildren: 'none'}).load()
    const met = (Object.keys(STEPS) as (keyof typeof STEPS)[]).filter(id => {
      const step = STEPS[id]
      return 'check' in step && step.check.watches === 'readingList' && step.check.met(rows)
    })
    expect(met).toEqual(['table'])
  })

  const ID = '0b0c3a52-7c1e-4a53-9a51-0d6f3f1b2c3d'
  const row = (depth: number, content: string, ...types: string[]) =>
    ({depth, content, properties: {[typesProp.name]: types}}) as unknown as SubtreeRow
  const holds = (step: StepId, ...rows: SubtreeRow[]) => stepById(step)!.check!.met([row(0, 'Practice'), ...rows])

  it.each<[string, StepId, SubtreeRow, SubtreeRow]>([
    ['a finished reference', 'ref', row(1, `Start reading ((${ID}))`), row(1, 'Start reading ((emm')],
    ['a reference, not an embed', 'ref', row(1, `((${ID}))`), row(1, `!((${ID}))`)],
    ['an embed, not a reference', 'embed', row(1, `!((${ID}))`), row(1, `((${ID}))`)],
    ['a time in a note, not in the video\'s address', 'videoNote', row(2, 'The bunny wakes up at 0:30'), row(1, 'https://example.com/v?start=0:30')],
    ['a graded card', 'card', row(1, 'What?', SRS_SM25_TYPE), row(1, 'What?')],
    ['a linked place', 'place', row(1, '[[Eiffel Tower]]'), row(1, '@@eiffel')],
    ['a place without a page', 'place', row(1, `((${ID}))`), row(1, 'Eiffel Tower')],
    ['a place, not a day', 'place', row(1, '[[Eiffel Tower]]'), row(1, '[[December 25th, 2026]]')],
    ['a to-do with a day', 'date', row(1, 'Train [[December 25th, 2026]]', TODO_TYPE), row(1, 'Train [[December 25th, 2026]]')],
    ['a day, not a page called friday', 'date', row(1, '[[2026-12-25]]', TODO_TYPE), row(1, '[[friday]]', TODO_TYPE)],
  ])('hold for %s', (_, step, done, notYet) => {
    expect(holds(step, notYet)).toBe(false)
    expect(holds(step, done)).toBe(true)
  })

  it.each(['rate', 'rateInTable'] as const)('take no rating on the list itself for a book\'s (%s)', step => {
    const rated = (depth: number) => ({...row(depth, 'Emma'), properties: {[RATING]: '4'}})
    const {met} = stepById(step)!.check!
    expect(met([rated(0), rated(1)])).toBe(step === 'rate')
    expect(met([rated(0), row(1, 'Emma')])).toBe(false)
    expect(met([row(0, 'My reading list'), rated(1), rated(1)])).toBe(true)
  })

  it('ask for the map on the plan itself', () => {
    const met = stepById('map')!.check!.met
    expect(met([row(0, 'A weekend', MAP_TYPE)])).toBe(true)
    expect(met([row(0, 'A weekend'), row(1, 'See the sights', MAP_TYPE)])).toBe(false)
  })
})

// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { turnIntoTable } from '@/plugins/tables/convert'
import { tablesDataExtension } from '@/plugins/tables/dataExtension'
import { COLUMN_TYPE } from '@/plugins/tables/schema'
import { STEPS } from '../lessons'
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
})

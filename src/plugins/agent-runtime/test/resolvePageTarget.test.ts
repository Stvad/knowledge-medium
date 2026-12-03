// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { aliasesProp } from '@/data/properties'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import { resolvePageTarget } from '../targets'

const WS = 'ws-1'

describe('resolvePageTarget', () => {
  let sharedDb: TestDb
  let repo: Repo

  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    repo = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}, startSyncObserver: false}).repo
    repo.setActiveWorkspaceId(WS)
  })

  it('binds to a page that claims the name between the lookup and the create', async () => {
    // A sync arrival or another tab, written raw: it lands AFTER the pre-check
    // saw the name unclaimed. Creating a second page for it would trip the
    // alias-uniqueness trigger and roll the whole call back; the writing tx
    // looks the alias up again and binds to the claimant instead.
    const handle = repo.query.aliasLookup({workspaceId: WS, alias: 'Raced Page'})
    const load = handle.load.bind(handle)
    let raced = false
    handle.load = async () => {
      const found = await load()
      if (!raced) {
        raced = true
        await sharedDb.db.writeTransaction(async tx => {
          await tx.execute(
            `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json,
               created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
             VALUES ('claimant', ?, NULL, 'a0', 'Raced Page', ?, 0, 0, 0, 'u', 'u', 0)`,
            [WS, JSON.stringify({[aliasesProp.name]: ['Raced Page']})],
          )
        })
      }
      return found
    }

    const target = await resolvePageTarget(repo, 'Raced Page', 'test-verb')

    expect(raced).toBe(true)
    expect(target).toEqual({id: 'claimant', kind: 'page', created: false})
  })
})

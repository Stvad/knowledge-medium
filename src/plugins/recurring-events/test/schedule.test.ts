// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, propertyValue } from '@/data/api'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo, type CreateTestRepoOptions } from '@/data/test/createTestRepo'
import { createTypedChild } from '@/data/typedRecords'
import type { AppEffectContext } from '@/extensions/core'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { todoDataExtension } from '@/plugins/todo/dataExtension'
import { TODO_TYPE } from '@/plugins/todo/schema'
import { recurringEventsDataExtension } from '../dataExtension.ts'
import { reconcileWorkspace, recurringEventsEffect } from '../schedule.ts'
import { noticeDaysProp, OCCURRENCE_TYPE, RECURRING_EVENT_TYPE, ruleProp } from '../schema.ts'

const WS = 'ws-1'
const DAY = '2027-01-10'

let sharedDb: TestDb
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { await resetTestDb(sharedDb.db) })

const setup = async (options: Partial<CreateTestRepoOptions> = {}): Promise<Repo> => {
  const {repo} = createTestRepo({
    db: sharedDb.db,
    extensions: [dailyNotesDataExtension, todoDataExtension, recurringEventsDataExtension],
    ...options,
  })
  await repo.tx(
    tx => tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Alex'}),
    {scope: ChangeScope.BlockDefault},
  )
  return repo
}

const addEvent = (repo: Repo, rule: string): Promise<string> =>
  repo.tx(tx => createTypedChild(repo, tx, {
    parentId: 'page', content: 'event', types: [RECURRING_EVENT_TYPE], properties: [propertyValue(ruleProp, rule)],
  }), {scope: ChangeScope.BlockDefault})

const occurrences = async (repo: Repo): Promise<string[]> =>
  (await repo.queryBlocks({workspaceId: WS, types: [OCCURRENCE_TYPE]})).map(row => row.content).toSorted()

describe('reconcileWorkspace', () => {
  it('writes every event, and opens no transaction when nothing changed', async () => {
    const repo = await setup()
    await addEvent(repo, 'yearly on Mar 12')
    await addEvent(repo, 'yearly on Apr 2')
    const settled = new Map<string, string>()
    await reconcileWorkspace(repo, WS, DAY, settled)
    expect(await occurrences(repo)).toEqual(['[[April 2nd, 2027]]', '[[March 12th, 2027]]'])

    const tx = vi.spyOn(repo, 'tx')
    await reconcileWorkspace(repo, WS, DAY, settled)
    expect(tx).not.toHaveBeenCalled()
    await reconcileWorkspace(repo, WS, '2027-03-13', settled)
    expect(await occurrences(repo)).toContain('[[March 12th, 2028]]')
  })

  it('runs an event again when its rule or its notice changes', async () => {
    const repo = await setup()
    const event = await addEvent(repo, 'yearly on Mar 12')
    const settled = new Map<string, string>()
    await reconcileWorkspace(repo, WS, DAY, settled)
    await repo.tx(tx => tx.setProperty(event, ruleProp, 'yearly on Apr 2'), {scope: ChangeScope.BlockDefault})
    await reconcileWorkspace(repo, WS, DAY, settled)
    expect(await occurrences(repo)).toEqual(['[[April 2nd, 2027]]'])

    await repo.tx(tx => tx.setProperty(event, noticeDaysProp, 7), {scope: ChangeScope.BlockDefault})
    await reconcileWorkspace(repo, WS, DAY, settled)
    expect((await repo.queryBlocks({workspaceId: WS, types: [TODO_TYPE]})).map(row => row.content))
      .toEqual(['[[March 26th, 2027]]'])
  })

  it('stops between events once aborted', async () => {
    const repo = await setup()
    await addEvent(repo, 'yearly on Mar 12')
    await reconcileWorkspace(repo, WS, DAY, new Map(), AbortSignal.abort())
    expect(await occurrences(repo)).toEqual([])
  })

  it('waits for no retry, and says why, when rows need a repair', async () => {
    const repo = await setup()
    await addEvent(repo, 'yearly on Mar 12')
    vi.spyOn(repo, 'workspaceViewGap').mockResolvedValue({reason: 'rows not verified', transient: false})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await reconcileWorkspace(repo, WS, DAY, new Map())).toBeUndefined()
    expect(await occurrences(repo)).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rows not verified'))
    warn.mockRestore()
  })

  it('writes nothing while the device is behind, and asks to run again soon', async () => {
    const repo = await setup({backfillSyncGate: () => () => {}})
    await addEvent(repo, 'yearly on Mar 12')
    expect(await reconcileWorkspace(repo, WS, DAY, new Map())).toBeLessThan(60_000)
    expect(await occurrences(repo)).toEqual([])
  })

  it('writes nothing in a read-only workspace', async () => {
    const repo = await setup()
    await addEvent(repo, 'yearly on Mar 12')
    repo.setReadOnly(true)
    const tx = vi.spyOn(repo, 'tx')
    await reconcileWorkspace(repo, WS, DAY, new Map())
    expect(tx).not.toHaveBeenCalled()
  })

  it('writes the other events when one fails, and tries that one again', async () => {
    const repo = await setup()
    await addEvent(repo, 'yearly on Mar 12')
    await addEvent(repo, 'yearly on Apr 2')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const tx = vi.spyOn(repo, 'tx').mockRejectedValueOnce(new Error('boom'))
    const settled = new Map<string, string>()
    await reconcileWorkspace(repo, WS, DAY, settled)
    expect(await occurrences(repo)).toHaveLength(1)
    expect(log).toHaveBeenCalledOnce()
    await reconcileWorkspace(repo, WS, DAY, settled)
    expect(await occurrences(repo)).toHaveLength(2)
    tx.mockRestore()
    log.mockRestore()
  })
})

describe('recurringEventsEffect', () => {
  it('runs soon after an event is added, and after each change', async () => {
    const repo = await setup()
    // Loaded, so the subscription's first delivery comes before the edits below.
    await repo.queryBlocks({workspaceId: WS, types: [RECURRING_EVENT_TYPE]})
    const stop = await recurringEventsEffect.start({repo, workspaceId: WS} as AppEffectContext)
    try {
      const event = await addEvent(repo, 'every 1 year from 9000-05-05')
      // Each wait is shorter than the delay before the first scheduled run.
      await vi.waitFor(async () => expect(await occurrences(repo)).toEqual(['[[May 5th, 9000]]']), {timeout: 4_000})
      await repo.tx(tx => tx.setProperty(event, ruleProp, 'every 1 year from 9000-06-06'), {scope: ChangeScope.BlockDefault})
      await vi.waitFor(async () => expect(await occurrences(repo)).toEqual(['[[June 6th, 9000]]']), {timeout: 4_000})
    } finally {
      await (stop as () => void)()
    }
  }, 20_000)
})

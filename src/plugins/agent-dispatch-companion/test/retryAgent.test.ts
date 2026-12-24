// @vitest-environment node
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope, propertyValue } from '@/data/api'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { AGENT_PROPS } from '../chipState.ts'
import { agentDispatchCompanionDataExtension } from '../dataExtension.ts'
import { retryAgent } from '../retryAgent.ts'
import { agentStatusProp } from '../schema.ts'

let testDb: TestDb
let repo: Repo
beforeAll(async () => { testDb = await createTestDb() })
afterAll(async () => { await testDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(testDb.db)
  repo = createTestRepo({db: testDb.db, extensions: [agentDispatchCompanionDataExtension]}).repo
})

const request = 'Summarize this [[Review Bot]]'

const failedTask = async (properties: Record<string, unknown> = {}) => {
  const id = await repo.tx(tx => tx.create({
    workspaceId: 'test-workspace', parentId: null, orderKey: 'a0', content: request,
    properties: {
      [AGENT_PROPS.status]: 'error', [AGENT_PROPS.watcher]: 'review',
      [AGENT_PROPS.watcherKind]: 'backlinks', ...properties,
    },
  }), {scope: ChangeScope.BlockDefault})
  return repo.block(id)
}

it('requests a retry without altering the original request or its failure details', async () => {
  const block = await failedTask({
    [AGENT_PROPS.executor]: 'codex',
    [AGENT_PROPS.session]: 'codex:thread-1',
    [AGENT_PROPS.resumeOptions]: {version: 1, executor: 'codex'},
    [AGENT_PROPS.attempts]: 3,
    'other-property': 'keep',
    [AGENT_PROPS.error]: 'Authentication expired',
    [AGENT_PROPS.activity]: 'Thinking',
    [AGENT_PROPS.activityAt]: 120,
    [AGENT_PROPS.cancel]: 121,
  })
  const before = (await block.load())!

  await retryAgent(block)

  const row = (await block.load())!
  expect(row.properties).toStrictEqual({
    ...before.properties,
    [AGENT_PROPS.retryAt]: expect.any(Number),
  })
  expect(row.content).toBe(before.content)
})

it('keeps a run that advanced since the user opened the failed chip', async () => {
  const block = await failedTask()
  await repo.tx(tx => tx.setProperties(block.id, {set: [propertyValue(agentStatusProp, 'running')]}),
    {scope: ChangeScope.BlockDefault})

  await retryAgent(block)

  expect((await block.load())!.properties[AGENT_PROPS.retryAt]).toBeUndefined()
})

it('does not request a retry without the original watcher', async () => {
  const block = await failedTask({[AGENT_PROPS.watcher]: ''})

  await retryAgent(block)

  expect((await block.load())!.properties[AGENT_PROPS.retryAt]).toBeUndefined()
})

it.each([
  {kind: undefined, key: 'reply', marker: true, allowed: true},
  {kind: undefined, key: 'row-reply', marker: true, allowed: false},
  {kind: undefined, key: 'reply', marker: false, allowed: false},
  {kind: undefined, key: null, marker: false, allowed: false},
  {kind: 'query', key: 'reply', marker: true, allowed: false},
])('uses daemon reply provenance for a legacy failure ($kind, $key, $marker)', async ({kind, key, marker, allowed}) => {
  const block = await failedTask({[AGENT_PROPS.watcherKind]: kind, [AGENT_PROPS.attempts]: 1})
  if (key) {
    await repo.tx(tx => tx.create({
      workspaceId: 'test-workspace', parentId: block.id, orderKey: 'a0', content: 'Failure reply',
      properties: {[AGENT_PROPS.reply]: marker, 'agent:subtreeKey': `${key}:${block.id}:1`},
    }), {scope: ChangeScope.BlockDefault})
  }

  await retryAgent(block)

  expect((await block.load())!.properties[AGENT_PROPS.retryAt]).toEqual(allowed ? expect.any(Number) : undefined)
})

it('does not write retry metadata onto a deleted task', async () => {
  const block = await failedTask()
  await repo.tx(tx => tx.delete(block.id), {scope: ChangeScope.BlockDefault})

  await retryAgent(block)

  const row = await repo.tx(tx => tx.get(block.id), {scope: ChangeScope.BlockDefault})
  expect(row?.properties[AGENT_PROPS.retryAt]).toBeUndefined()
})

it('allows the task to disappear before Retry is selected', async () => {
  await expect(retryAgent(repo.block('missing-task'))).resolves.toBeUndefined()
})

it('does not open a transaction for a read-only workspace', async () => {
  const block = await failedTask()
  repo.setReadOnly(true)
  const tx = vi.spyOn(repo, 'tx')

  try {
    await retryAgent(block)
    expect(tx).not.toHaveBeenCalled()
  } finally {
    tx.mockRestore()
  }
})

it('runs a deferred task now, keeping its run and dropping a Stop the retry supersedes', async () => {
  const block = await failedTask({
    [AGENT_PROPS.status]: 'queued', [AGENT_PROPS.watcherKind]: 'query', [AGENT_PROPS.retryAfter]: Date.now() + 60_000,
    [AGENT_PROPS.attempts]: 1, [AGENT_PROPS.cancel]: 120,
  })

  await retryAgent(block)

  const properties = (await block.load())!.properties
  expect(properties).toMatchObject({[AGENT_PROPS.status]: 'queued', [AGENT_PROPS.attempts]: 1, [AGENT_PROPS.retryAt]: expect.any(Number)})
  expect(properties[AGENT_PROPS.cancel]).toBeUndefined()
})

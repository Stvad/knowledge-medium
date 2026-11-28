// @vitest-environment node
import {DatabaseSync} from 'node:sqlite'
import {describe, expect, it, vi} from 'vitest'
import type {BridgeClient} from '@knowledge-medium/agent-cli/client'
import {createGraph} from '../src/graph'

const setup = () => {
  const runCommand = vi.fn(async () => ({}))
  const graph = createGraph({bridgeUrl: 'http://localhost', runCommand} as unknown as BridgeClient)
  return {graph, runCommand}
}

describe('dispatch activity writes', () => {
  it('sends the step start and label in one non-undoable write and refreshes repeated labels', async () => {
    const {graph, runCommand} = setup()
    await graph.setActivity('source', 'km: comments', 1_000)
    await graph.setActivity('source', 'km: comments', 31_000)
    expect(runCommand.mock.calls).toEqual([
      [{type: 'update-block', id: 'source', contributorId: null, undoable: false, exactIds: true,
        properties: {'agent:activity': 'km: comments', 'agent:activity-at': 1_000}}, undefined],
      [{type: 'update-block', id: 'source', contributorId: null, undoable: false, exactIds: true,
        properties: {'agent:activity': 'km: comments', 'agent:activity-at': 31_000}}, undefined],
    ])
  })

  it('clears the timestamp whenever lifecycle writes clear activity, and timestamps queued labels', async () => {
    const {graph, runCommand} = setup()
    for (const status of ['running', 'done', 'error'] as const) {
      await graph.setTaskProps('source', {status, activity: null, nowMs: 2_000})
      expect(runCommand).toHaveBeenLastCalledWith(expect.objectContaining({
        properties: {'agent:status': status, 'agent:updated-at': 2_000, 'agent:activity': '', 'agent:activity-at': 0},
      }), undefined)
    }
    await graph.setTaskProps('source', {status: 'queued', activity: 'waiting', nowMs: 3_000})
    expect(runCommand).toHaveBeenLastCalledWith(expect.objectContaining({
      properties: {'agent:status': 'queued', 'agent:updated-at': 3_000, 'agent:activity': 'waiting', 'agent:activity-at': 3_000},
    }), undefined)
    await graph.setTaskProps('source', {status: 'done', nowMs: 4_000})
    expect(runCommand).toHaveBeenLastCalledWith(expect.objectContaining({
      properties: {'agent:status': 'done', 'agent:updated-at': 4_000},
    }), undefined)
  })
})

describe('memory entries', () => {
  // The app's own blocks shape, cut to the columns the query reads, with the
  // two indexes it can use.
  const sqliteGraph = () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE blocks (id TEXT PRIMARY KEY, workspace_id TEXT, parent_id TEXT, order_key TEXT,
        content TEXT, deleted INTEGER DEFAULT 0, is_field_form INTEGER);
      CREATE INDEX idx_blocks_parent_order ON blocks (parent_id, order_key, id) WHERE deleted = 0;
      CREATE INDEX idx_blocks_workspace_active ON blocks (workspace_id) WHERE deleted = 0;
    `)
    const insert = db.prepare('INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, deleted, is_field_form) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const add = (id: string, parentId: string | null, {ws = 'ws', deleted = 0, field = null as number | null} = {}) =>
      insert.run(id, ws, parentId, id, `text ${id}`, deleted, field)
    const statements: string[] = []
    const runCommand = vi.fn(async (command: {sql: string, params: unknown[]}) => {
      statements.push(command.sql)
      return db.prepare(command.sql).all(...(command.params as never[]))
    })
    const graph = createGraph({bridgeUrl: 'http://localhost', runCommand} as unknown as BridgeClient)
    const plan = (sql: string, params: unknown[]) =>
      db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])).map(row => String(row.detail))
    return {db, add, graph, runCommand, statements, plan}
  }

  it('reads the memory and its shared notes, without the mention, field rows, tombstones or other workspaces', async () => {
    const {add, graph} = sqliteGraph()
    add('mem', 'page')
    add('note', 'mem')
    add('note-child', 'note')
    add('field', 'mem', {field: 1})
    add('gone', 'mem', {deleted: 1})
    add('mention', 'note')
    add('reply', 'mention')
    add('shared', 'elsewhere')
    add('shared-child', 'shared')
    add('foreign', 'elsewhere', {ws: 'other'})
    add('unrelated', 'page')

    const entries = await graph.memoryEntries({memoryId: 'mem', sharedRoots: ['shared', 'shared', 'note', 'foreign'], mentionId: 'mention'})
    expect(entries?.map(entry => entry.id).sort()).toEqual(['note', 'note-child', 'shared', 'shared-child'])
    expect(entries?.find(entry => entry.id === 'note')?.content).toBe('text note')
  })

  it('seeds from indexes instead of walking the workspace', async () => {
    const {add, graph, runCommand, plan} = sqliteGraph()
    add('mem', 'page')
    await graph.memoryEntries({memoryId: 'mem', sharedRoots: ['shared'], mentionId: 'mention'})
    const [[command]] = runCommand.mock.calls
    const detail = plan(command.sql, command.params)
    expect(detail.filter(line => /SCAN blocks|idx_blocks_workspace_active/.test(line))).toEqual([])
  })
})

describe('memory outline', () => {
  it('reads the prompt\'s outline and its shared notes from one view\'s bounds, embeds expanded', async () => {
    const {graph, runCommand} = setup()
    runCommand.mockImplementation(async (command: {format?: string}) => (command.format === 'json'
      ? {rows: [{id: 'own'}, {id: 'shared', embedded: {parentId: 'elsewhere', breadcrumb: []}}]}
      : 'Memory  ^mem') as never)

    expect(await graph.memoryOutline('mem')).toEqual({text: 'Memory  ^mem', sharedRoots: ['shared']})
    const views = runCommand.mock.calls.map(([command]) => command as Record<string, unknown>)
    expect(views).toHaveLength(2)
    expect(views[1]).toEqual({...views[0], format: 'json'})
    expect(views[0]).not.toHaveProperty('expandRefs')
  })
})

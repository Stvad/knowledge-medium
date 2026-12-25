// @vitest-environment node

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import {
  editorSelection,
  exitEditModeForBlock,
  focusBlock,
  focusedBlockLocationProp,
  isEditingProp,
  topLevelBlockIdProp,
} from '@/data/properties'
import { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'

const WS = 'ws-1'
const USER = {id: 'user-1'}
const NOTE_SCOPE = 'outline:root'

interface Harness {
  h: TestDb
  repo: Repo
}

const setup = async (): Promise<Harness> => {
  await resetTestDb(sharedDb.db)
  const h = sharedDb
  const { repo } = createTestRepo({
    db: h.db,
    user: USER,
    newId: () => crypto.randomUUID(),
  })
  repo.setActiveWorkspaceId(WS)

  await repo.tx(async tx => {
    await tx.create({id: 'root', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Root'})
    await tx.create({id: 'note-1', workspaceId: WS, parentId: 'root', orderKey: 'a0', content: 'Note'})
    await tx.create({id: 'note-2', workspaceId: WS, parentId: 'root', orderKey: 'a1', content: 'Other'})
    await tx.create({
      id: 'ui',
      workspaceId: WS,
      parentId: null,
      orderKey: 'z0',
      content: 'UI',
    })
  }, {scope: ChangeScope.BlockDefault, description: 'seed focusBlock fixture'})
  await repo.block('ui').set(topLevelBlockIdProp, 'root')

  return {h, repo}
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })

beforeEach(async () => {
  env = await setup()
})
afterEach(() => { vi.restoreAllMocks() })

describe('focusBlock', () => {
  it('focuses on a surface whose stored edit flag is malformed', async () => {
    const uiStateBlock = env.repo.block('ui')
    await env.h.db.writeTransaction(tx => tx.execute(
      "UPDATE blocks SET properties_json = json_set(properties_json, '$.isEditing', 5) WHERE id = 'ui'"))
    env.repo.cache.deleteSnapshot('ui')
    await uiStateBlock.load()

    await focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE})
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)?.blockId).toBe('note-1')
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false)
  })

  it('preserves edit mode when a same-location normal focus write lands after edit mode', async () => {
    const uiStateBlock = env.repo.block('ui')

    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE})
    await focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE})

    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: 'note-1',
      renderScopeId: NOTE_SCOPE,
    })
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
  })

  it('still exits edit mode when normal focus moves to another block', async () => {
    const uiStateBlock = env.repo.block('ui')

    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE})
    await focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE})

    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: 'note-2',
      renderScopeId: NOTE_SCOPE,
    })
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false)
  })
})

/** Issues `requests` while a tx holds the repo's write lock, so they all
 *  queue behind it — the state a burst of key presses meets while an earlier
 *  write is still committing — then lets them through and waits for them. */
const behindHeldWriteLock = async (repo: Repo, requests: () => Promise<unknown>[]): Promise<void> => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const held = new Promise<void>(resolve => { entered = resolve })
  const holder = repo.tx(async () => { entered(); await gate }, {scope: ChangeScope.UiState, description: 'hold write lock'})
  await held
  const issued = requests()
  release()
  await holder
  await Promise.all(issued)
}

const focusTxCount = (repo: Repo): number =>
  repo.metrics().txLog.filter(entry => entry.description === 'focus block').length

describe('focusBlock under a burst of requests', () => {
  it('writes requests that queue behind an unstarted focus write in one transaction, ending on the last', async () => {
    const uiStateBlock = env.repo.block('ui')
    const before = focusTxCount(env.repo)

    await behindHeldWriteLock(env.repo, () => ['note-1', 'note-2', 'note-1', 'note-2', 'note-1']
      .map(id => focusBlock(uiStateBlock, id, {renderScopeId: NOTE_SCOPE})))

    expect(focusTxCount(env.repo) - before).toBe(1)
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({blockId: 'note-1', renderScopeId: NOTE_SCOPE})
  })

  it('resolves every joined request only once the shared write has committed', async () => {
    const uiStateBlock = env.repo.block('ui')
    const seen: unknown[] = []
    await behindHeldWriteLock(env.repo, () => [
      focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE})
        .then(() => seen.push(uiStateBlock.peekProperty(focusedBlockLocationProp))),
      focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE}),
    ])

    expect(seen).toEqual([{blockId: 'note-2', renderScopeId: NOTE_SCOPE}])
  })

  it('keeps edit mode that an earlier joined request entered when a later one refocuses the same location', async () => {
    const uiStateBlock = env.repo.block('ui')
    await behindHeldWriteLock(env.repo, () => [
      focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE}),
      focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE}),
    ])

    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
  })

  it('leaves edit mode when a later joined request moves focus elsewhere', async () => {
    const uiStateBlock = env.repo.block('ui')
    await behindHeldWriteLock(env.repo, () => [
      focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE}),
      focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE}),
    ])

    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false)
  })

  it('keeps the caret placement of the last joined request that carried one', async () => {
    const uiStateBlock = env.repo.block('ui')
    await behindHeldWriteLock(env.repo, () => [
      focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE, selection: {start: 1, end: 1}}),
      focusBlock(uiStateBlock, 'note-2', {edit: true, renderScopeId: NOTE_SCOPE, selection: {start: 3, end: 3}}),
      focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE}),
    ])

    expect(uiStateBlock.peekProperty(editorSelection)).toEqual({blockId: 'note-2', start: 3, end: 3})
  })

  it('does not join a request across another write requested in between', async () => {
    const uiStateBlock = env.repo.block('ui')
    // j, Enter, j while an earlier write holds the lock: Enter's edit flag
    // must land on the block it was pressed on, not the one the second j reached.
    await behindHeldWriteLock(env.repo, () => [
      focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE}),
      uiStateBlock.set(isEditingProp, true),
      focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE}),
    ])

    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({blockId: 'note-2', renderScopeId: NOTE_SCOPE})
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false)
  })

  it('keeps edit mode across a handoff whose outgoing exit was requested between two focus writes', async () => {
    const uiStateBlock = env.repo.block('ui')
    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE})
    await behindHeldWriteLock(env.repo, () => [
      focusBlock(uiStateBlock, 'note-2', {edit: true, renderScopeId: NOTE_SCOPE}),
      exitEditModeForBlock(uiStateBlock, 'note-1', NOTE_SCOPE),
      focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE}),
    ])

    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({blockId: 'note-1', renderScopeId: NOTE_SCOPE})
    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
  })

  it('gives a request made while a focus write is committing a write of its own', async () => {
    const uiStateBlock = env.repo.block('ui')
    const realTx = env.repo.tx.bind(env.repo)
    let late: Promise<void> | undefined
    // The first focus tx issues another request once it is writing, i.e.
    // after it has read the requests it will write.
    vi.spyOn(env.repo, 'tx').mockImplementationOnce(((fn, opts) => realTx(tx => fn(new Proxy(tx, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown
        if (typeof value !== 'function') return value
        if (key !== 'setProperty') return value.bind(target)
        return (...args: unknown[]) => {
          late ??= focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE})
          return value.apply(target, args)
        }
      },
    })), opts)) as typeof env.repo.tx)

    await focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE})
    await late

    expect(late).toBeDefined()
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({blockId: 'note-2', renderScopeId: NOTE_SCOPE})
  })

  it('does not strand later requests behind a write whose tx was refused', async () => {
    const uiStateBlock = env.repo.block('ui')
    vi.spyOn(env.repo, 'tx').mockImplementationOnce((() => Promise.reject(new Error('refused'))) as typeof env.repo.tx)

    await expect(focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE})).rejects.toThrow('refused')
    await focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE})

    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({blockId: 'note-2', renderScopeId: NOTE_SCOPE})
  })

  it('starts a new write for a request made after the queued one has begun', async () => {
    const uiStateBlock = env.repo.block('ui')
    const before = focusTxCount(env.repo)

    await focusBlock(uiStateBlock, 'note-1', {renderScopeId: NOTE_SCOPE})
    await focusBlock(uiStateBlock, 'note-2', {renderScopeId: NOTE_SCOPE})

    expect(focusTxCount(env.repo) - before).toBe(2)
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({blockId: 'note-2', renderScopeId: NOTE_SCOPE})
  })
})

describe('exitEditModeForBlock', () => {
  it('clears the edit flag when this block still owns edit mode (a genuine tap-away)', async () => {
    const uiStateBlock = env.repo.block('ui')
    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE})

    await exitEditModeForBlock(uiStateBlock, 'note-1', NOTE_SCOPE)

    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(false)
    // The focus location is left intact — only the edit flag is cleared.
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: 'note-1',
      renderScopeId: NOTE_SCOPE,
    })
  })

  it('is a no-op once another block has taken over edit mode (block→block handoff)', async () => {
    const uiStateBlock = env.repo.block('ui')
    // note-1 is editing; a tap on note-2 hands edit mode over (focusBlock
    // commits first) — then note-1's outgoing editor blurs and tries to exit.
    // The stale clear must NOT clobber note-2's edit mode (else the keyboard
    // drops and it takes a second tap to resume). This is the exact ordering
    // an unconditional `setIsEditing(false)` got wrong.
    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE})
    await focusBlock(uiStateBlock, 'note-2', {edit: true, renderScopeId: NOTE_SCOPE})

    await exitEditModeForBlock(uiStateBlock, 'note-1', NOTE_SCOPE)

    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: 'note-2',
      renderScopeId: NOTE_SCOPE,
    })
  })

  it('is a no-op when another render-scope copy of the same block owns edit mode', async () => {
    const uiStateBlock = env.repo.block('ui')
    const EMBED_SCOPE = 'embed:xyz'
    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: NOTE_SCOPE})
    await focusBlock(uiStateBlock, 'note-1', {edit: true, renderScopeId: EMBED_SCOPE})

    await exitEditModeForBlock(uiStateBlock, 'note-1', NOTE_SCOPE)

    expect(uiStateBlock.peekProperty(isEditingProp)).toBe(true)
    expect(uiStateBlock.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: 'note-1',
      renderScopeId: EMBED_SCOPE,
    })
  })
})

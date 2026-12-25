// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { ChangeScope } from '@/data/api'
import { childrenViewFacet, surfaceOwnerFacet } from '@/data/childrenView'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import { outlineSurfaceOf } from '@/data/outlineSurface'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { recordTxStatements } from '@/data/test/txStatements'
import { isCollapsedProp } from '@/data/properties'
import { Repo } from '@/data/repo'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { captureMediaVerb } from '../captureMediaVerb'
import { pasteDecisionVerb, type PasteDecision, type PasteRequest } from '../decision'
import {
  pasteChordIntent,
  pasteEditModeMultilineText,
  pasteFromClipboard,
  pasteMultilineText,
  pasteResolvedDecision,
  planEditModeMultilinePaste,
  planSingleBlockPaste,
  resolvePasteWithMediaCapture,
} from '../operations'

const WS = 'ws-1'

interface Harness {
  h: TestDb
  repo: Repo
}

const setup = async (): Promise<Harness> => {
  // Shared DB opened once per file (beforeAll), reset here per test.
  await resetTestDb(sharedDb.db)
  const h = sharedDb
  const { repo } = createTestRepo({
    db: sharedDb.db,
    user: {id: 'user-1'},
  })
  return {h, repo}
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { env = await setup() })

const createBlock = async (
  id: string,
  content: string,
  parentId: string | null,
  orderKey: string,
): Promise<void> => {
  await env.repo.tx(tx => tx.create({
    id,
    workspaceId: WS,
    parentId,
    orderKey,
    content,
  }), {scope: ChangeScope.BlockDefault})
}

const childContents = async (parentId: string): Promise<string[]> => {
  const rows = await env.repo.query.children({id: parentId}).load()
  return rows.map(row => row.content)
}

describe('pasteMultilineText', () => {
  it('uses the target occurrence to distinguish a drawn child from a hidden one', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')
    await createBlock('child', 'Child', 'target', 'a0')
    await createBlock('next', 'Next', 'root', 'a1')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      childrenViewFacet.of(({parent, surface}) => parent.id === 'target' && surface.renderScopeId !== 'outline'
        ? {id: 'test.filtered', read: () => ({load: async () => []})}
        : null),
    ]))

    const target = env.repo.block('target')
    await pasteMultilineText('Child paste', target, env.repo, {scopeRootId: 'root', renderScopeId: 'outline'})
    await pasteMultilineText('Sibling paste', target, env.repo, {scopeRootId: 'root', renderScopeId: 'filtered'})
    await pasteMultilineText('Programmatic paste', target, env.repo, {scopeRootId: 'root'})

    expect(await childContents('target')).toEqual(['Programmatic paste', 'Child paste', 'Child'])
    expect(await childContents('root')).toEqual(['Target', 'Sibling paste', 'Next'])
  })

  it('keeps the paste unapplied if the target moves while its drawn list loads', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('old-parent', 'Old parent', 'root', 'a0')
    await createBlock('new-parent', 'New parent', 'root', 'a1')
    await createBlock('target', '', 'old-parent', 'a0')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      childrenViewFacet.of(({parent}) => parent.id === 'target'
        ? {id: 'test.stale', read: () => ({load: async () => {
          await env.repo.mutate.move({id: 'target', parentId: 'new-parent', position: {kind: 'first'}})
          return []
        }})}
        : null),
    ]))

    const pasted = await pasteMultilineText('First\nSecond', env.repo.block('target'), env.repo,
      {scopeRootId: 'root', renderScopeId: 'outline'})

    expect(pasted).toHaveLength(0)
    expect(await childContents('old-parent')).toEqual([])
    expect(await childContents('new-parent')).toEqual([''])
    expect(await childContents('target')).toEqual([])
  })

  it('refuses a paste when the target’s parent moves out of the projected result', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('projection', 'Projection', 'root', 'a0')
    await createBlock('source', 'Source', 'root', 'a1')
    await createBlock('result', 'Result', 'source', 'a0')
    await createBlock('note-parent', 'Note parent', 'result', 'a0')
    await createBlock('target', '', 'note-parent', 'a0')
    const outline = outlineSurfaceOf({scopeRootId: 'root', renderScopeId: 'outline'})!
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      surfaceOwnerFacet.of(({renderScopeId}) => renderScopeId === 'projection-scope'
        ? {blockId: 'projection', surface: outline}
        : null),
      childrenViewFacet.of(({parent}) => {
        if (parent.id === 'projection') return {id: 'test.projection', read: () => ({load: async () => [
          {kind: 'nested-surface', renderScopeId: 'projection-scope', members: ['result']},
        ]})}
        if (parent.id !== 'target') return null
        return {id: 'test.stale', read: () => ({load: async () => {
          await env.repo.mutate.move({id: 'note-parent', parentId: 'source', position: {kind: 'last'}})
          return []
        }})}
      }),
    ]))

    const pasted = await pasteMultilineText('First\nSecond', env.repo.block('target'), env.repo,
      {scopeRootId: 'result', renderScopeId: 'projection-scope'})

    expect(pasted).toHaveLength(0)
    expect(await childContents('source')).toEqual(['Result', 'Note parent'])
    expect(await childContents('note-parent')).toEqual([''])
  })

  it('keeps a deleted target untouched when deletion lands during the drawn read', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', '', 'root', 'a0')
    env.repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      childrenViewFacet.of(({parent}) => parent.id === 'target'
        ? {id: 'test.deleted', read: () => ({load: async () => {
          await env.repo.mutate.delete({id: 'target'})
          return []
        }})}
        : null),
    ]))

    const pasted = await pasteMultilineText('Pasted', env.repo.block('target'), env.repo,
      {scopeRootId: 'root', renderScopeId: 'outline'})

    expect(pasted).toHaveLength(0)
    expect(await childContents('root')).toEqual([])
    expect(await env.h.db.getOptional('SELECT content, deleted FROM blocks WHERE id = ?', ['target']))
      .toMatchObject({content: '', deleted: 1})
  })

  it('uses an empty target block as the first pasted root', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('empty', '', 'root', 'a0')
    await createBlock('next', 'Next', 'root', 'a1')

    const pasted = await pasteMultilineText(
      '- Alpha\n  - Detail\n- Beta',
      env.repo.block('empty'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(pasted[0]?.id).toBe('empty')
    expect(env.repo.block('empty').peek()?.content).toBe('Alpha')
    expect(await childContents('empty')).toEqual(['Detail'])
    expect(await childContents('root')).toEqual(['Alpha', 'Beta', 'Next'])
  })

  it('keeps a paste contiguous when a blank target WITH children absorbs the first root', async () => {
    // A FLAT clipboard comes out NESTED here: Beta lands as Alpha's child,
    // because the blank target absorbed Alpha. Accepted — keeping the pasted
    // run together beats preserving its flatness.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('empty', '', 'root', 'a1')
    await createBlock('kid', 'Kid', 'empty', 'a0')
    await createBlock('next', 'Next', 'root', 'a2')

    await pasteMultilineText('Alpha\nBeta', env.repo.block('empty'), env.repo, {scopeRootId: 'root'})

    expect(env.repo.block('empty').peek()?.content).toBe('Alpha')
    expect(await childContents('empty')).toEqual(['Beta', 'Kid'])
    expect(await childContents('root')).toEqual(['Alpha', 'Next'])
  })

  it('keeps a NESTED paste at its clipboard depth when a blank target with children absorbs', async () => {
    // Same collision as the editor path: the blank target becomes `Project`,
    // whose own tasks claim the first-child slot, so `Notes` must stay a peer
    // of the target rather than joining the task list.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('empty', '', 'root', 'a1')
    await createBlock('kid', 'Kid', 'empty', 'a0')
    await createBlock('next', 'Next', 'root', 'a2')

    await pasteMultilineText(
      '- Project\n  - Task 1\n  - Task 2\n- Notes',
      env.repo.block('empty'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(env.repo.block('empty').peek()?.content).toBe('Project')
    expect(await childContents('empty')).toEqual(['Task 1', 'Task 2', 'Kid'])
    expect(await childContents('root')).toEqual(['Project', 'Notes', 'Next'])
  })

  it('inserts a multi-block paste between tied siblings without losing content (#198)', async () => {
    // The insertion neighbours (the target and its next sibling) share an
    // order_key. The old keysBetween(lower, upper) threw "<key> >= <key>" on the
    // equal bounds, rolling back the whole tx → the pasted blocks vanished.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('t1', 'T1', 'root', 'a1')
    await createBlock('t2', 'T2', 'root', 'a1')  // tied with t1
    await createBlock('t3', 'T3', 'root', 'a2')

    const pasted = await pasteMultilineText(
      'Alpha\nBeta',
      env.repo.block('t1'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(pasted).toHaveLength(2)
    // The pasted run lands EXACTLY after t1 — between t1 and t2 — breaking the
    // tie (re-keys t2), not past the whole run. No lost content.
    expect(await childContents('root')).toEqual(['T1', 'Alpha', 'Beta', 'T2', 'T3'])
  })

  it('pastes after an expanded target as first visible children', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('parent', 'Parent', 'root', 'a0')
    await createBlock('old-child', 'Old child', 'parent', 'a0')
    await createBlock('sibling', 'Sibling', 'root', 'a1')

    await pasteMultilineText(
      'Pasted\nSecond',
      env.repo.block('parent'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(await childContents('parent')).toEqual(['Pasted', 'Second', 'Old child'])
    expect(await childContents('root')).toEqual(['Parent', 'Sibling'])
  })

  it('reveals a collapsed scope-root target when pasting as its children', async () => {
    // Pasting onto a nested scope root (scopeRootId === target.id) inserts
    // the roots as its children; if it's collapsed they'd be hidden, so the
    // paste must reveal it (same invariant as create-child / move).
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('sr', 'Scope root', 'root', 'a0')
    await createBlock('existing', 'Existing', 'sr', 'a0')
    await env.repo.mutate.setProperty({id: 'sr', schema: isCollapsedProp, value: true})

    await pasteMultilineText('Alpha\nBeta', env.repo.block('sr'), env.repo, {scopeRootId: 'sr'})

    expect(env.repo.block('sr').peek()?.properties[isCollapsedProp.name]).toBe(false)
    expect(await childContents('sr')).toEqual(['Alpha', 'Beta', 'Existing'])
  })

  it('pastes after a collapsed target as a visible sibling', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('parent', 'Parent', 'root', 'a0')
    await createBlock('old-child', 'Old child', 'parent', 'a0')
    await createBlock('sibling', 'Sibling', 'root', 'a1')
    await env.repo.block('parent').set(isCollapsedProp, true)

    await pasteMultilineText(
      'Pasted',
      env.repo.block('parent'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(await childContents('root')).toEqual(['Parent', 'Pasted', 'Sibling'])
    expect(await childContents('parent')).toEqual(['Old child'])
  })

  it('pastes on the zoomed top-level block inside the visible subtree', async () => {
    await createBlock('workspace-root', 'Workspace root', null, 'a0')
    await createBlock('page', 'Page', 'workspace-root', 'a0')
    await createBlock('existing', 'Existing', 'page', 'a0')

    await pasteMultilineText(
      'Pasted',
      env.repo.block('page'),
      env.repo,
      {scopeRootId: 'page'},
    )

    expect(await childContents('workspace-root')).toEqual(['Page'])
    expect(await childContents('page')).toEqual(['Pasted', 'Existing'])
  })

  it('pastes on a parentless top-level block as children instead of no-oping', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('existing', 'Existing', 'root', 'a0')

    await pasteMultilineText(
      'Pasted',
      env.repo.block('root'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(await childContents('root')).toEqual(['Pasted', 'Existing'])
  })

  it('can force sibling placement for range-style paste', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('parent', 'Parent', 'root', 'a0')
    await createBlock('old-child', 'Old child', 'parent', 'a0')
    await createBlock('sibling', 'Sibling', 'root', 'a1')

    await pasteMultilineText(
      'Pasted',
      env.repo.block('parent'),
      env.repo,
      {placement: 'sibling', scopeRootId: 'root'},
    )

    expect(await childContents('root')).toEqual(['Parent', 'Pasted', 'Sibling'])
    expect(await childContents('parent')).toEqual(['Old child'])
  })

  describe("position: 'before'", () => {
    const abcWithBlankB = async (): Promise<void> => {
      await createBlock('root', 'Root', null, 'a0')
      await createBlock('a', 'A', 'root', 'a0')
      await createBlock('b', '', 'root', 'a1')
      await createBlock('c', 'C', 'root', 'a2')
    }

    it('keeps a multi-root paste in clipboard order onto a blank target (#497)', async () => {
      // The target absorbs a root but its order key does NOT move, so absorbing
      // the FIRST root put it after roots #2..N — the run came out reversed.
      await abcWithBlankB()

      await pasteMultilineText(
        'Alpha\nBeta\nGamma',
        env.repo.block('b'),
        env.repo,
        {position: 'before', scopeRootId: 'root'},
      )

      expect(await childContents('root')).toEqual(['A', 'Alpha', 'Beta', 'Gamma', 'C'])
      expect(env.repo.block('b').peek()?.content).toBe('Gamma')
    })

    it('returns the pasted roots in clipboard order, absorbed root included', async () => {
      // Callers focus `pasted[0]` (vim Shift+P, paste_before_selection), so the
      // absorbed root must appear at ITS position in the run, not first.
      await abcWithBlankB()

      const pasted = await pasteMultilineText(
        'Alpha\nBeta\nGamma',
        env.repo.block('b'),
        env.repo,
        {position: 'before', scopeRootId: 'root'},
      )

      expect(pasted.map(block => block.peek()?.content)).toEqual(['Alpha', 'Beta', 'Gamma'])
      expect(pasted.at(-1)?.id).toBe('b')
    })

    it('reparents the absorbed root\'s children onto the target', async () => {
      await abcWithBlankB()

      await pasteMultilineText(
        '- Alpha\n  - A1\n- Gamma\n  - G1',
        env.repo.block('b'),
        env.repo,
        {position: 'before', scopeRootId: 'root'},
      )

      expect(await childContents('root')).toEqual(['A', 'Alpha', 'Gamma', 'C'])
      expect(await childContents('b')).toEqual(['G1'])
    })

    it('inserts before a non-blank target without absorbing', async () => {
      await createBlock('root', 'Root', null, 'a0')
      await createBlock('a', 'A', 'root', 'a0')
      await createBlock('b', 'B', 'root', 'a1')

      await pasteMultilineText(
        'Alpha\nBeta',
        env.repo.block('b'),
        env.repo,
        {position: 'before', scopeRootId: 'root'},
      )

      expect(await childContents('root')).toEqual(['A', 'Alpha', 'Beta', 'B'])
    })

    it('absorbs the FIRST root on a blank scope root, whose run lands inside it', async () => {
      // No sibling slot, so the roots become first CHILDREN — after the target
      // whatever `position` says. Taking the last root there would invert it.
      await createBlock('root', 'Root', null, 'a0')
      await createBlock('sr', '', 'root', 'a0')
      await createBlock('existing', 'Existing', 'sr', 'a0')

      await pasteMultilineText(
        'Alpha\nBeta\nGamma',
        env.repo.block('sr'),
        env.repo,
        {position: 'before', scopeRootId: 'sr'},
      )

      expect(env.repo.block('sr').peek()?.content).toBe('Alpha')
      expect(await childContents('sr')).toEqual(['Beta', 'Gamma', 'Existing'])
    })

    it('breaks a tie below the target when pasting before it', async () => {
      await createBlock('root', 'Root', null, 'a0')
      await createBlock('a', 'A', 'root', 'a1')
      await createBlock('b', '', 'root', 'a1') // tied with A
      await createBlock('c', 'C', 'root', 'a2')

      await pasteMultilineText(
        'Alpha\nBeta',
        env.repo.block('b'),
        env.repo,
        {position: 'before', scopeRootId: 'root'},
      )

      expect(await childContents('root')).toEqual(['A', 'Alpha', 'Beta', 'C'])
    })
  })

})

describe('pasteResolvedDecision', () => {
  // `text` is what a parse would have used; the tree must win over it.
  const treeDecision = {
    decision: {
      kind: 'split' as const,
      blocks: [
        {content: '## Heading', children: [{content: 'line one\nline two'}, {content: '- not a bullet'}]},
        {content: 'Second root'},
      ],
    },
    text: 'IGNORED',
  }

  it('creates the decision tree as-is: no markdown parse, multi-line content kept', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')
    await createBlock('next', 'Next', 'root', 'a1')

    const pasted = await pasteResolvedDecision(treeDecision, env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(pasted.map(block => block.peek()?.content)).toEqual(['## Heading', 'Second root'])
    expect(await childContents('root')).toEqual(['Target', '## Heading', 'Second root', 'Next'])
    expect(await childContents(pasted[0].id)).toEqual(['line one\nline two', '- not a bullet'])
  })

  const singleBlock = (text: string) => ({decision: {kind: 'single-block' as const}, text})

  it('pastes a single-block decision\'s text whole as one block', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')
    await createBlock('sibling', 'Sibling', 'root', 'a1')

    const pasted = await pasteResolvedDecision(singleBlock('- Alpha\n- Beta'), env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    // No markdown split, no bullet stripping.
    expect(pasted).toHaveLength(1)
    expect(pasted[0]?.peek()?.content).toBe('- Alpha\n- Beta')
    expect(await childContents('root')).toEqual(['Target', '- Alpha\n- Beta', 'Sibling'])
  })

  it('absorbs a single-block paste into a blank target, keeping newlines', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('empty', '', 'root', 'a0')
    await createBlock('next', 'Next', 'root', 'a1')

    const pasted = await pasteResolvedDecision(singleBlock('- Alpha\n- Beta'), env.repo.block('empty'), env.repo, {scopeRootId: 'root'})

    expect(pasted).toHaveLength(1)
    expect(pasted[0]?.id).toBe('empty')
    expect(env.repo.block('empty').peek()?.content).toBe('- Alpha\n- Beta')
    expect(await childContents('root')).toEqual(['- Alpha\n- Beta', 'Next'])
  })

  it('no-ops a single-block paste of blank text, as a parse would', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')

    const pasted = await pasteResolvedDecision(singleBlock('   \n  '), env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(pasted).toEqual([])
    expect(await childContents('root')).toEqual(['Target'])
  })

})

describe('pasteEditModeMultilineText', () => {
  it('keeps a newer stored edit when the editor paste was planned against old text', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Original', 'root', 'a0')
    const target = env.repo.block('target')
    const plan = planEditModeMultilinePaste('First\nSecond', 'Original', {from: 8})!
    await target.setContent('New edit')

    const result = await pasteEditModeMultilineText(plan, target, env.repo,
      {scopeRootId: 'root', renderScopeId: 'outline'})

    expect(result).toBeNull()
    expect(await childContents('root')).toEqual(['New edit'])
    expect(await childContents('target')).toEqual([])
  })

  it('merges the first line at the caret and moves the suffix to the last pasted block', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'hello world', 'root', 'a0')
    await createBlock('next', 'Next', 'root', 'a1')

    const plan = planEditModeMultilinePaste('alpha\nbeta', 'hello world', {
      from: 'hello '.length,
      to: 'hello '.length,
    })
    expect(plan?.targetContent).toBe('hello alpha')

    const result = await pasteEditModeMultilineText(
      plan!,
      env.repo.block('target'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(env.repo.block('target').peek()?.content).toBe('hello alpha')
    expect(await childContents('root')).toEqual(['hello alpha', 'betaworld', 'Next'])
    expect(result?.focusBlock.id).not.toBe('target')
    expect(result?.focusOffset).toBe('beta'.length)
  })

  it('preserves a pasted fenced code block body instead of merging only its first line', async () => {
    // A fenced block parses to ONE multi-line root. The first-line merge
    // would drop the code body, keeping just the ``` opener — regression fix.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'note: ', 'root', 'a0')

    const fence = '```js\nconst x = 1\n```'
    const plan = planEditModeMultilinePaste(fence, 'note: ', {
      from: 'note: '.length,
      to: 'note: '.length,
    })
    expect(plan?.targetContent).toBe(`note: ${fence}`)

    await pasteEditModeMultilineText(
      plan!,
      env.repo.block('target'),
      env.repo,
      {scopeRootId: 'root'},
    )
    expect(env.repo.block('target').peek()?.content).toBe(`note: ${fence}`)
    // A single-root fence adds no extra blocks.
    expect(await childContents('root')).toEqual([`note: ${fence}`])
  })

  it('merges a pre-built tree root whole at the caret — no first-line or bullet rule', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'see  now', 'root', 'a0')

    const plan = planEditModeMultilinePaste(
      [{content: '- kept\nverbatim', children: [{content: 'child'}]}, {content: 'last'}],
      'see  now',
      {from: 'see '.length, to: 'see '.length},
    )
    expect(plan?.targetContent).toBe('see - kept\nverbatim')
    expect(plan?.suffix).toBe(' now')

    await pasteEditModeMultilineText(plan!, env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(await childContents('root')).toEqual(['see - kept\nverbatim', 'last now'])
    expect(await childContents('target')).toEqual(['child'])
  })

  it('inserts edit-mode paste siblings between tied neighbours without losing content (#198)', async () => {
    // The edited block ties with its next sibling, so the trailing pasted
    // sibling's order_key bounds are equal — the old keysBetween threw and rolled
    // the paste back, dropping the line.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'hello world', 'root', 'a1')
    await createBlock('tied', 'Tied', 'root', 'a1')  // tied with target
    await createBlock('after', 'After', 'root', 'a2')

    const plan = planEditModeMultilinePaste('alpha\nbeta', 'hello world', {
      from: 'hello '.length,
      to: 'hello '.length,
    })

    const result = await pasteEditModeMultilineText(
      plan!,
      env.repo.block('target'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(env.repo.block('target').peek()?.content).toBe('hello alpha')
    // The new sibling lands EXACTLY after the edited block — between it and the
    // tied 'Tied' sibling (re-keys 'Tied'), not past the whole run.
    expect(await childContents('root')).toEqual(['hello alpha', 'betaworld', 'Tied', 'After'])
    expect(result?.focusBlock.peek()?.content).toBe('betaworld')
  })

  it('parents children of the first pasted root under the edited block', async () => {
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'prefix ', 'root', 'a0')
    await createBlock('next', 'Next', 'root', 'a1')

    const plan = planEditModeMultilinePaste('- Parent\n  - Child\n- Sibling', 'prefix ', {
      from: 'prefix '.length,
      to: 'prefix '.length,
    })

    const result = await pasteEditModeMultilineText(
      plan!,
      env.repo.block('target'),
      env.repo,
      {scopeRootId: 'root'},
    )

    expect(env.repo.block('target').peek()?.content).toBe('prefix Parent')
    expect(await childContents('target')).toEqual(['Child'])
    expect(await childContents('root')).toEqual(['prefix Parent', 'Sibling', 'Next'])
    expect(result?.focusBlock.peek()?.content).toBe('Sibling')
  })

  it('lands a FLAT paste as first children when the edited block has children', async () => {
    // The caret split's tail follows the edited line instead of jumping past
    // its subtree. Safe to nest here because the absorbed root is childless,
    // so nothing else is competing for the first-child slot.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'hello world', 'root', 'a1')
    await createBlock('kid', 'Kid', 'target', 'a0')
    await createBlock('next', 'Next', 'root', 'a2')

    const plan = planEditModeMultilinePaste('alpha\nbeta', 'hello world', {
      from: 'hello '.length,
      to: 'hello '.length,
    })

    await pasteEditModeMultilineText(plan!, env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(env.repo.block('target').peek()?.content).toBe('hello alpha')
    expect(await childContents('target')).toEqual(['betaworld', 'Kid'])
    expect(await childContents('root')).toEqual(['hello alpha', 'Next'])
  })

  it('still nests a paste whose LATER root has children — only root #1 contests the slot', async () => {
    // Pins whose children matter. Root #1 (`alpha`) is childless, so nothing
    // competes for the first-child slot and the run stays contiguous, even
    // though the clipboard is nested further down. Widening the rule to "the
    // clipboard is nested anywhere" would wrongly push this run out to sibling
    // placement.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Header ', 'root', 'a1')
    await createBlock('kid', 'Kid', 'target', 'a0')
    await createBlock('next', 'Next', 'root', 'a2')

    const plan = planEditModeMultilinePaste('alpha\n- beta\n  - b1\n- gamma', 'Header ', {
      from: 'Header '.length,
      to: 'Header '.length,
    })

    await pasteEditModeMultilineText(plan!, env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(env.repo.block('target').peek()?.content).toBe('Header alpha')
    expect(await childContents('target')).toEqual(['beta', 'gamma', 'Kid'])
    expect(await childContents('root')).toEqual(['Header alpha', 'Next'])
  })

  it('reveals a collapsed target whose absorbed root brings children', async () => {
    // The absorbed root's children reparent onto the target no matter how
    // placement resolves, so a collapsed target must be revealed or the paste
    // lands invisible — with focus on a block that isn't rendered.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Header ', 'root', 'a1')
    await createBlock('kid', 'Kid', 'target', 'a0')
    await env.repo.block('target').set(isCollapsedProp, true)

    const plan = planEditModeMultilinePaste('- P\n  - T1\n  - T2', 'Header ', {
      from: 'Header '.length,
      to: 'Header '.length,
    })

    await pasteEditModeMultilineText(plan!, env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(env.repo.block('target').peek()?.properties[isCollapsedProp.name]).toBe(false)
    expect(await childContents('target')).toEqual(['T1', 'T2', 'Kid'])
  })

  it('keeps a NESTED paste at its clipboard depth when the edited block has a parent in scope', async () => {
    // The absorbed root owns the first-child slot, so `Notes` — a peer of
    // `Project` in the clipboard — must stay a peer of the edited block, not
    // join `Project`'s task list where nothing distinguishes it from a task.
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Header ', 'root', 'a1')
    await createBlock('kid', 'Kid', 'target', 'a0')
    await createBlock('next', 'Next', 'root', 'a2')

    const plan = planEditModeMultilinePaste(
      '- Project\n  - Task 1\n  - Task 2\n- Notes',
      'Header ',
      {from: 'Header '.length, to: 'Header '.length},
    )

    await pasteEditModeMultilineText(plan!, env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(env.repo.block('target').peek()?.content).toBe('Header Project')
    expect(await childContents('target')).toEqual(['Task 1', 'Task 2', 'Kid'])
    expect(await childContents('root')).toEqual(['Header Project', 'Notes', 'Next'])
  })

  it('keeps remaining lines visible when editing the zoomed top-level block', async () => {
    await createBlock('workspace-root', 'Workspace root', null, 'a0')
    await createBlock('page', 'Page', 'workspace-root', 'a0')
    await createBlock('existing', 'Existing', 'page', 'a0')

    const plan = planEditModeMultilinePaste(' title\nchild', 'Page', {
      from: 'Page'.length,
      to: 'Page'.length,
    })

    await pasteEditModeMultilineText(
      plan!,
      env.repo.block('page'),
      env.repo,
      {scopeRootId: 'page'},
    )

    expect(await childContents('workspace-root')).toEqual(['Page title'])
    expect(await childContents('page')).toEqual(['child', 'Existing'])
  })
})

describe('planEditModeMultilinePaste: the first pasted line', () => {
  const pasteAt = (pasted: string) => {
    const plan = planEditModeMultilinePaste(pasted, 'see now', {from: 'see '.length})!
    return {target: plan.targetContent, blocks: plan.parsed.map(block => block.content)}
  }

  it('drops the marker of an empty first bullet', () => {
    expect(pasteAt('- \n  - child')).toEqual({target: 'see ', blocks: ['', 'child']})
    expect(pasteAt('+\n\n')).toEqual({target: 'see now', blocks: ['']})
  })

  it('drops the marker of a bullet holding a Unicode line separator', () => {
    expect(pasteAt('- x\u2028y\nnext').target).toBe('see x\u2028y')
  })

  it('ends the first line at a lone carriage return', () => {
    expect(pasteAt('a\rb\n')).toEqual({target: 'see a', blocks: ['a', 'b']})
  })

  it('keeps the spaces around a line pasted as text', () => {
    expect(pasteAt(' and \n').target).toBe('see  and now')
  })
})

describe('pasteChordIntent', () => {
  const key = (over: Partial<KeyboardEvent>): Parameters<typeof pasteChordIntent>[0] => ({
    metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: 'v', ...over,
  })

  it('classifies Cmd/Ctrl+V as a split paste', () => {
    expect(pasteChordIntent(key({metaKey: true}))).toBe('split')
    expect(pasteChordIntent(key({ctrlKey: true}))).toBe('split')
  })

  it('classifies Cmd/Ctrl+Shift+V as a single-block paste', () => {
    // Browsers report the key as 'V' when Shift is held.
    expect(pasteChordIntent(key({metaKey: true, shiftKey: true, key: 'V'}))).toBe('single-block')
    expect(pasteChordIntent(key({ctrlKey: true, shiftKey: true, key: 'v'}))).toBe('single-block')
  })

  it('ignores non-paste keys and AltGr/Option pastes', () => {
    expect(pasteChordIntent(key({metaKey: true, key: 'c'}))).toBeNull()
    expect(pasteChordIntent(key({key: 'v'}))).toBeNull()
    expect(pasteChordIntent(key({metaKey: true, altKey: true}))).toBeNull()
  })
})

describe('planSingleBlockPaste', () => {
  it('replaces the selected range and places the cursor after the insert', () => {
    const plan = planSingleBlockPaste('AAA', {from: 0, to: 5})
    expect(plan).toEqual({insert: 'AAA', from: 0, to: 5, cursor: 3})
  })

  it('normalizes CRLF/CR to LF so the cursor stays inside the document', () => {
    const plan = planSingleBlockPaste('one\r\ntwo\rthree', {from: 2, to: 2})
    expect(plan.insert).toBe('one\ntwo\nthree')
    expect(plan.cursor).toBe(2 + 'one\ntwo\nthree'.length)
  })
})

describe('pasteFromClipboard (shortcut/programmatic paste)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const stubClipboard = (text: string) =>
    vi.stubGlobal('navigator', {clipboard: {readText: async () => text}})

  it('honors a forced single-block override from the verb (no split)', async () => {
    // Shortcut paste goes through pasteDecisionVerb too, so a plugin
    // preference like "always paste verbatim" applies here as well.
    stubClipboard('alpha\nbeta')
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')
    env.repo.setRuntimeContributions(pasteDecisionVerb.implFacet, 'test-paste', [
      () => ({kind: 'single-block'}),
    ])

    const pasted = await pasteFromClipboard(env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(pasted).toHaveLength(1)
    expect(pasted[0]?.peek()?.content).toBe('alpha\nbeta')
    expect(await childContents('root')).toEqual(['Target', 'alpha\nbeta'])
  })

  it('applies a verb decorator text rewrite', async () => {
    stubClipboard('one')
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')
    env.repo.setRuntimeContributions(pasteDecisionVerb.decoratorsFacet, 'test-paste', [
      // Synchronous — the decision is resolved via `runSync`.
      next => req => ({...(next(req) as PasteDecision), text: `${req.text}-rewritten`}),
    ])

    const pasted = await pasteFromClipboard(env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(pasted[0]?.peek()?.content).toBe('one-rewritten')
  })

  it('pastes a block tree a verb override built', async () => {
    stubClipboard('ignored')
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')
    env.repo.setRuntimeContributions(pasteDecisionVerb.implFacet, 'test-paste', [
      () => ({kind: 'split', blocks: [{content: 'Parent', children: [{content: 'Child'}]}]}),
    ])

    const pasted = await pasteFromClipboard(env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    expect(await childContents('root')).toEqual(['Target', 'Parent'])
    expect(await childContents(pasted[0].id)).toEqual(['Child'])
  })

  it('defaults to the historical outline paste with no contributions', async () => {
    stubClipboard('- Alpha\n- Beta')
    await createBlock('root', 'Root', null, 'a0')
    await createBlock('target', 'Target', 'root', 'a0')

    await pasteFromClipboard(env.repo.block('target'), env.repo, {scopeRootId: 'root'})

    // Default shell decision is `split` → markdown parsed, bullets stripped.
    expect(await childContents('root')).toEqual(['Target', 'Alpha', 'Beta'])
  })
})

describe('resolvePasteWithMediaCapture', () => {
  // The attachments plugin's decision rule, inline so this test needs none of the
  // heavy capture deps: a paste carrying file(s) is `media`, else defer to the default.
  const mediaWhenFiles = pasteDecisionVerb.decorator(
    next => req => (req.files && req.files.length > 0 ? { kind: 'media' as const } : next(req)),
  )
  // The helper only forwards files to the (stubbed) capture verb; it never reads them.
  const files = [{} as File]
  // Narrow override (not Partial<PasteRequest>) so `surface: 'shell'` stays literal and
  // the shell variant of the discriminated union is preserved.
  const req = (over: { text?: string; files?: readonly File[] } = {}): PasteRequest => ({
    text: '',
    intent: 'split',
    surface: 'shell',
    ...over,
  })
  const repo = {} as Repo // capture is stubbed; repo is forwarded, not used

  it('passes a non-media paste straight through, no capture', async () => {
    const runtime = resolveFacetRuntimeSync([mediaWhenFiles, captureMediaVerb.impl(() => ({ references: ['((x))'] }))])
    const r = await resolvePasteWithMediaCapture(runtime, req({ text: 'hello' }), { repo, workspaceId: 'ws' })
    expect(r).toEqual({ decision: { kind: 'split' }, text: 'hello' })
  })

  it('captures media, splices the reference text per file, and re-decides as text', async () => {
    const seen: { workspaceId: string }[] = []
    const runtime = resolveFacetRuntimeSync([
      mediaWhenFiles,
      captureMediaVerb.impl(i => {
        seen.push({ workspaceId: i.workspaceId })
        return { references: ['((a))', '((b))'] }
      }),
    ])
    const r = await resolvePasteWithMediaCapture(runtime, req({ text: 'note', files }), { repo, workspaceId: 'ws-x' })
    expect(seen[0]).toEqual({ workspaceId: 'ws-x' })
    // Re-decided with files stripped → no longer media; clipboard text then one reference/line.
    expect(r?.decision.kind).toBe('split')
    expect(r?.text).toBe('note\n((a))\n((b))')
  })

  it('re-decides without the html, which describes the text before the references were spliced in', async () => {
    const htmlSeen: (string | undefined)[] = []
    const runtime = resolveFacetRuntimeSync([
      mediaWhenFiles,
      pasteDecisionVerb.before(r => { htmlSeen.push(r.html) }),
      captureMediaVerb.impl(() => ({ references: ['((a))'] })),
    ])
    const r = await resolvePasteWithMediaCapture(
      runtime,
      { ...req({ text: 'note', files }), html: '<img src="https://e.com/a.png">' },
      { repo, workspaceId: 'ws' },
    )
    expect(htmlSeen).toEqual(['<img src="https://e.com/a.png">', undefined])
    expect(r?.text).toBe('note\n((a))')
  })

  it('keeps the html for the re-decision when nothing was captured', async () => {
    const htmlSeen: (string | undefined)[] = []
    const runtime = resolveFacetRuntimeSync([
      mediaWhenFiles,
      pasteDecisionVerb.before(r => { htmlSeen.push(r.html) }),
      captureMediaVerb.impl(() => ({ references: [] })),
    ])
    const r = await resolvePasteWithMediaCapture(
      runtime,
      { ...req({ text: '', files }), html: '<h1>Doc</h1>' },
      { repo, workspaceId: 'ws' },
    )
    // Not null: the html alone is still something to paste.
    expect(r).not.toBeNull()
    expect(htmlSeen).toEqual(['<h1>Doc</h1>', '<h1>Doc</h1>'])
  })

  it('returns null when capture yields no references and there is no text', async () => {
    const runtime = resolveFacetRuntimeSync([mediaWhenFiles, captureMediaVerb.impl(() => ({ references: [] }))])
    expect(await resolvePasteWithMediaCapture(runtime, req({ text: '', files }), { repo, workspaceId: 'ws' })).toBeNull()
  })

  it('reports a capture throw, and the text half still pastes', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue(1)
    const runtime = resolveFacetRuntimeSync([
      mediaWhenFiles,
      captureMediaVerb.impl(() => {
        throw new Error('boom')
      }),
    ])
    const r = await resolvePasteWithMediaCapture(runtime, req({ text: 'kept', files }), { repo, workspaceId: 'ws' })
    expect(r?.text).toBe('kept')
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })

  it('captures nothing for a block whose workspace is gone, and says so', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue(1)
    const capture = vi.fn(() => ({ references: ['((a))'] }))
    const runtime = resolveFacetRuntimeSync([mediaWhenFiles, captureMediaVerb.impl(capture)])
    const r = await resolvePasteWithMediaCapture(runtime, req({ text: 'kept', files }), { repo, workspaceId: null })
    expect(capture).not.toHaveBeenCalled()
    expect(r?.text).toBe('kept')
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })
})

describe('a paste writes its blocks together', () => {
  /** `lines` top-level lines, each with one child, as clipboard text. */
  const outline = (lines: number): string =>
    Array.from({length: lines}, (_, n) => `- line ${n}\n  - under ${n}`).join('\n')

  const pasteText = (lines: number, target: string) =>
    pasteMultilineText(outline(lines), env.repo.block(target), env.repo)
  const pasteInEditor = (lines: number, target: string) =>
    pasteEditModeMultilineText(
      planEditModeMultilinePaste(outline(lines), 'Target', {from: 6})!, env.repo.block(target), env.repo)

  it.each([['block', pasteText], ['editor', pasteInEditor]] as const)(
    '%s paste: the statements do not grow with the lines', async (_, paste) => {
      env.repo.setActiveWorkspaceId(WS)
      await createBlock('root', 'Root', null, 'a0')
      const statementsFor = async (lines: number): Promise<number> => {
        const target = `target-${lines}`
        await createBlock(target, 'Target', 'root', `a${lines}`)
        const statements = await recordTxStatements(sharedDb.db, () => paste(lines, target))
        expect(statements.some(sql => sql.includes('INSERT INTO blocks'))).toBe(true)
        return statements.length
      }
      expect(await statementsFor(30)).toBe(await statementsFor(5))
    })

  it.each([['block', pasteText], ['editor', pasteInEditor]] as const)(
    '%s paste: one undo removes it and one redo brings it back', async (_, paste) => {
      env.repo.setActiveWorkspaceId(WS)
      await createBlock('root', 'Root', null, 'a0')
      await createBlock('target', 'Target', 'root', 'a0')
      const tree = () => sharedDb.db.getAll(
        'SELECT id, parent_id, order_key, content, properties_json FROM blocks WHERE deleted = 0 ORDER BY id')
      const before = await tree()
      await paste(8, 'target')
      const pasted = await tree()
      expect(pasted.length).toBeGreaterThan(before.length + 10)
      await env.repo.undo()
      expect(await tree()).toEqual(before)
      await env.repo.redo()
      expect(await tree()).toEqual(pasted)
    })
})

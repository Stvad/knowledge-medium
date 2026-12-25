/**
 * What one outline gesture costs, from the call its UI action makes to the last
 * derived row, with no query handle mounted.
 *
 * A gesture that should cost the same wherever it runs has two arms, a small
 * one and a large one (`…-in-500` against `…-in-10`): work that grows between
 * them is proportional to siblings, subtree, selection or backlinks. Every
 * repetition starts from the same tree, by undoing the one before it, and
 * is checked in SQL.
 */

import {ChangeScope} from '@/data/api'
import type {Block} from '@/data/block.js'
import {
  editorSelection, focusBlock, focusedBlockLocationProp, isCollapsedProp, selectionStateProp,
} from '@/data/properties.js'
import type {Repo} from '@/data/repo.js'
import {getLayoutSessionBlock, getUIStateBlock} from '@/data/stateBlocks.js'
import {insertDrawnBlock} from '@/data/structuralInsert.js'
import {moveBlocksTo} from '@/plugins/move-blocks/moveBlocks.js'
import {cycleTodoState} from '@/plugins/todo/actions.js'
import {statusProp, TODO_TYPE} from '@/plugins/todo/schema.js'
import {bindBlockActionContext, createSharedBlockActions, type BlockAction} from '@/shortcuts/blockActions.js'
import {mergeUp} from '@/shortcuts/blockMergeGesture.js'
import {ActionContextTypes, type ActionTrigger, type BlockShortcutDependencies} from '@/shortcuts/types.js'
import {applyToAllBlocksInSelection} from '@/shortcuts/utils.js'
import {deleteBlocksThroughUi} from '@/utils/deleteBlockThroughUi.js'
import {insertPanelRow} from '@/utils/panelLayoutProjection.js'
import {panelRenderScopeId} from '@/utils/renderScope.js'
import type {MeasureOptions} from '../core/measure.js'
import {createPage} from '../fixture/content.js'
import {BENCH_USER, withRepo} from '../fixture/graph.js'
import type {Suite} from '../core/suite.js'

const WIDE = 500
const NARROW = 10
const MAX_REPS = 5

const BLOCKS = {scope: ChangeScope.BlockDefault}
const TRIGGER = {type: 'bench'} as unknown as ActionTrigger

interface Row {
  parent_id: string | null
  content: string
  properties_json: string
  deleted: number
}

type Gesture<T> = Omit<MeasureOptions<T>, 'warmup' | 'probes' | 'settle' | 'landed'> & {
  /** Undo entries one repetition leaves, `prepare`'s included. */
  undo?: number
  landed: (prepared: T) => Promise<boolean>
}

const addChildren = (repo: Repo, parentId: string, n: number, text = 'Child'): Promise<string[]> =>
  repo.mutate.insertChildren({parentId, items: Array.from({length: n}, (_, i) => ({content: `${text} ${i}`}))})

const writes: Suite = ({blocks, run: measured}) => withRepo({blocks}, async ({db, repo, manifest, probes, settle}) => {
  const {workspaceId, pageChild, hubLarge, hubSmall} = manifest
  const row = (id: string): Promise<Row> =>
    db.get<Row>('SELECT parent_id, content, properties_json, deleted FROM blocks WHERE id = ?', [id])
  const isUnder = async (ids: readonly string[], parentId: string): Promise<boolean> =>
    (await Promise.all(ids.map(row))).every(r => r.parent_id === parentId && r.deleted === 0)
  const isDeleted = async (ids: readonly string[]): Promise<boolean> =>
    (await Promise.all(ids.map(row))).every(r => r.deleted === 1)
  const childAt = async (parentId: string, index: number): Promise<string | undefined> =>
    (await db.getAll<{id: string}>(
      'SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0 AND is_field_form IS NULL ORDER BY order_key, id LIMIT 1 OFFSET ?',
      [parentId, index]))[0]?.id

  const gesture = async <T = void>({undo = 0, prepare, ...options}: Gesture<T>): Promise<void> => {
    const takeBack = async () => { for (let i = 0; i < undo; i++) await repo.undo() }
    const ran = await measured<T>({
      reps: MAX_REPS, ...options, warmup: 2, probes, settle,
      prepare: async rep => {
        if (rep > 0) await takeBack()
        return await prepare?.(rep) as T
      },
    })
    if (ran) await takeBack()
  }

  const session = await getLayoutSessionBlock(await getUIStateBlock(repo, workspaceId, BENCH_USER, {}), 'bench')
  const page = await repo.tx(tx => createPage(repo, tx, workspaceId, 'Writes bench', 'z0'), BLOCKS)
  const panel = repo.block(await insertPanelRow(repo, session, page))
  await repo.load(panel.id)
  const surface = {
    uiStateBlock: panel,
    scopeRootId: page,
    scopeRootForcesOpen: true,
    renderScopeId: panelRenderScopeId(panel.id, page),
    propertyDisplay: {childBacked: true, workspace: 'inherit', panel: 'inherit'},
  } as const
  const depsFor = (block: Block): BlockShortcutDependencies => ({block, ...surface})
  const actions = createSharedBlockActions({repo})
  const act = async (action: BlockAction, id: string) => { await action.handler(depsFor(repo.block(id)), TRIGGER) }
  const actOnAll = async (action: BlockAction, ids: readonly string[]) => {
    await applyToAllBlocksInSelection(bindBlockActionContext(ActionContextTypes.NORMAL_MODE, action))
      .handler({...surface, selectedBlocks: ids.map(id => repo.block(id)), anchorBlock: null}, TRIGGER)
  }

  /** `n` siblings under a parent of their own, `n / 2` of them before `at`. */
  const list = async (n: number) => {
    const [parent] = await addChildren(repo, page, 1, `List of ${n}`)
    const ids = await addChildren(repo, parent, n)
    await repo.load(parent, {children: true})
    return {parent, ids, at: ids[n / 2]}
  }
  /** `n` blocks: a root with sections of nine notes under it. */
  const tree = async (n: number) => {
    const [root] = await addChildren(repo, page, 1, `Tree of ${n}`)
    const sections = await addChildren(repo, root, Math.floor(n / 10), 'Section')
    const notes: string[] = []
    for (const section of sections) notes.push(...await addChildren(repo, section, 9, 'Note'))
    return {root, all: [root, ...sections, ...notes]}
  }
  const note = async (content: string) => {
    const [id] = await repo.mutate.insertChildren({parentId: page, items: [{content}]})
    await repo.load(id)
    return id
  }
  const has = async (id: string, text: string) => (await row(id)).properties_json.includes(text)
  const panelProperty = async (name: string) =>
    JSON.stringify((JSON.parse((await row(panel.id)).properties_json) as Record<string, unknown>)[name] ?? null)
  const setContent = (id: string, content: string) => repo.block(id).setContent(content)

  await repo.load(pageChild)
  await gesture({
    id: 'edit-content',
    what: 'Save new text in one plain block',
    prepare: rep => `Edited ${rep}`,
    run: text => setContent(pageChild, text),
    landed: async text => (await row(pageChild)).content === text,
  })

  const linker = await note('Linker')
  const linkedTo = async (target: string) => (await db.get<{n: number}>(
    'SELECT count(*) AS n FROM block_references WHERE source_id = ? AND target_id = ?', [linker, target])).n === 1
  await gesture({
    id: 'edit-add-link',
    what: 'Save text that gained a [[link]] to an existing page',
    undo: 1,
    run: () => setContent(linker, 'Linker, see [[Hub small]]'),
    landed: () => linkedTo(hubSmall),
  })
  await gesture({
    id: 'edit-mint-page',
    what: 'Save text that gained a [[link]] to a page that does not exist',
    undo: 1,
    prepare: rep => `Minted ${rep}`,
    run: title => setContent(linker, `Linker, see [[${title}]]`),
    landed: async title => (await db.getAll(
      'SELECT 1 FROM block_references r JOIN blocks b ON b.id = r.target_id WHERE r.source_id = ? AND b.content = ? AND b.deleted = 0',
      [linker, title])).length === 1,
  })

  for (const n of [NARROW, WIDE]) {
    const {parent, ids, at} = await list(n)
    const middle = n / 2
    const previous = ids[middle - 1]
    let made: string | undefined
    await gesture({
      id: `new-sibling-in-${n}`,
      what: `Enter at the end of a block with ${n} siblings`,
      undo: 1,
      run: async () => { made = (await insertDrawnBlock(repo.block(at), surface, {kind: 'enter'}))?.id },
      landed: async () => made !== undefined && await childAt(parent, middle + 1) === made,
    })
    await gesture({
      id: `split-in-${n}`,
      what: `Enter in the middle of a block with ${n} siblings`,
      undo: 1,
      run: () => insertDrawnBlock(repo.block(at), surface, {
        kind: 'split', write: (_placement, commit) => commit(() => ({before: 'Before', after: 'After'})),
      }),
      landed: async () => await childAt(parent, middle + 1) === at && (await row(at)).content === 'After',
    })
    await gesture({
      id: `indent-in-${n}`,
      what: `Tab on a block with ${n} siblings`,
      undo: 1,
      run: () => act(actions.indentBlock, at),
      landed: () => isUnder([at], previous),
    })
    await gesture({
      id: `outdent-to-${n}`,
      what: `Shift+Tab into a list of ${n}`,
      undo: 2,
      prepare: () => act(actions.indentBlock, at),
      run: () => act(actions.outdentBlock, at),
      landed: () => isUnder([at], parent),
    })
    await gesture({
      id: `move-down-in-${n}`,
      what: `Move a block with ${n} siblings one place down`,
      undo: 1,
      run: () => act(actions.moveBlockDown, at),
      landed: async () => await childAt(parent, middle + 1) === at,
    })
  }

  const plain = await note('Plain')
  await gesture({
    id: 'collapse-toggle',
    what: 'Collapse a block',
    undo: 1,
    run: () => act(actions.toggleBlockCollapse, plain),
    landed: () => has(plain, `"${isCollapsedProp.name}":true`),
  })
  await gesture({
    id: 'todo-make',
    what: 'Turn a plain block into an open todo',
    undo: 1,
    run: () => cycleTodoState(repo.block(plain)),
    landed: () => has(plain, `"${TODO_TYPE}"`),
  })
  await gesture({
    id: 'todo-check',
    what: 'Check an open todo off',
    undo: 2,
    prepare: () => cycleTodoState(repo.block(plain)),
    run: () => cycleTodoState(repo.block(plain)),
    landed: () => has(plain, `"${statusProp.name}":"done"`),
  })
  await gesture({
    id: 'property-set',
    what: 'Give a block a property it did not have',
    undo: 1,
    run: () => repo.block(plain).set(statusProp, 'open'),
    landed: () => has(plain, `"${statusProp.name}":"open"`),
  })
  await gesture({
    id: 'property-unset',
    what: 'Remove a property from a block',
    undo: 2,
    prepare: () => repo.block(plain).set(statusProp, 'open'),
    run: () => repo.tx(tx => tx.unsetProperty(plain, statusProp), BLOCKS),
    landed: async () => !await has(plain, `"${statusProp.name}"`),
  })

  for (const [name, hub] of [['few', hubSmall], ['many', hubLarge]] as const) {
    const links = (await db.get<{n: number}>(
      `SELECT count(DISTINCT source_id) AS n FROM block_references WHERE target_id = ? AND source_id <> ?`, [hub, linker])).n
    await repo.load(hub)
    await gesture({
      id: `rename-page-${name}-backlinks`,
      what: `Rename a page ${links} blocks link to`,
      reps: 2,
      prepare: rep => `Hub ${name} ${rep}`,
      run: title => setContent(hub, title),
      landed: async title => (await db.get<{n: number}>(
        `SELECT count(*) AS n FROM block_references r JOIN blocks b ON b.id = r.source_id
          WHERE r.target_id = ? AND instr(b.content, '[[' || ? || ']]') > 0`, [hub, title])).n >= links,
    })
  }

  const focusOn = (id: string) => focusBlock(panel, id, {renderScopeId: surface.renderScopeId})
  const isFocused = async (id: string) => (await panelProperty(focusedBlockLocationProp.name)).includes(id)
  // Undo gives back the blocks a gesture changed, never the focus it moved.
  const upper = await note('Upper')
  const lower = await note('Lower')
  await gesture({
    id: 'merge-up',
    what: 'Backspace at the start of a childless block, moving focus to the one above',
    undo: 1,
    prepare: () => focusOn(lower),
    run: () => mergeUp({
      from: repo.block(lower), into: repo.block(upper), liveContent: 'Lower', surface, uiStateBlock: panel,
    }),
    landed: async () => await isDeleted([lower]) && (await row(upper)).content === 'UpperLower' && await isFocused(upper),
  })
  // A merge leaves the caret in the block it merged into, and a gesture made
  // while editing also asks for the editor's focus back.
  await focusOn(page)

  const [doomed, next] = (await list(2)).ids
  await gesture({
    id: 'delete-block',
    what: 'Delete one childless block, moving focus to the next',
    undo: 1,
    prepare: () => focusOn(doomed),
    run: () => act(actions.deleteBlock, doomed),
    landed: async () => await isDeleted([doomed]) && await isFocused(next),
  })
  for (const n of [10, 200]) {
    const {root, all} = await tree(n)
    await gesture({
      id: `delete-subtree-of-${n}`,
      what: `Delete a block with ${n} blocks under it, once confirmed`,
      reps: 3,
      undo: 1,
      run: () => repo.mutate.delete({id: root}),
      landed: () => isDeleted(all),
    })
    await gesture({
      id: `undo-delete-of-${n}`,
      what: `Undo that delete of ${n} blocks`,
      reps: 3,
      prepare: () => repo.mutate.delete({id: root}),
      run: () => repo.undo(),
      landed: async () => !await isDeleted(all.slice(-1)),
    })
    await gesture({
      id: `redo-delete-of-${n}`,
      what: `Redo that delete of ${n} blocks`,
      reps: 3,
      undo: 1,
      prepare: async () => {
        await repo.mutate.delete({id: root})
        await repo.undo()
      },
      run: () => repo.redo(),
      landed: () => isDeleted(all),
    })
  }
  await gesture({
    id: 'undo-edit',
    what: 'Undo one text edit',
    prepare: rep => setContent(pageChild, `To undo ${rep}`),
    run: () => repo.undo(),
    landed: async () => !(await row(pageChild)).content.startsWith('To undo'),
  })

  for (const n of [5, 50]) {
    const {ids} = await list(100)
    const selected = ids.slice(1, n + 1)
    await gesture({
      id: `indent-selection-of-${n}`,
      what: `Tab on ${n} selected blocks among 100 siblings`,
      reps: 2,
      undo: 1,
      run: () => actOnAll(actions.indentBlock, selected),
      landed: () => isUnder(selected, ids[0]),
    })
  }
  for (const n of [2, 15]) {
    const {ids} = await list(100)
    const selected = ids.slice(0, n)
    await gesture({
      id: `delete-selection-of-${n}`,
      what: `Delete ${n} selected childless blocks`,
      reps: 3,
      undo: 1,
      run: () => deleteBlocksThroughUi(selected.map(id => repo.block(id))),
      landed: () => isDeleted(selected),
    })
  }
  for (const n of [5, 50]) {
    const {ids} = await list(100)
    await gesture({
      id: `extend-selection-past-${n}`,
      what: `Shift+Down with ${n} blocks selected`,
      reps: 3,
      prepare: async () => {
        await focusOn(ids[n - 1])
        await panel.set(selectionStateProp, {selectedBlockIds: ids.slice(0, n), anchorBlockId: ids[0]})
      },
      run: () => act(actions.extendSelectionDown, ids[n - 1]),
      landed: async () => (await panelProperty(selectionStateProp.name)).includes(ids[n]),
    })
  }
  await panel.set(selectionStateProp, selectionStateProp.defaultValue)
  for (const [n, among] of [[5, 0], [50, 0], [50, WIDE]] as const) {
    const {ids} = await list(100)
    const target = among ? (await list(among)).parent : (await addChildren(repo, page, 1, 'Destination'))[0]
    const selected = ids.slice(0, n)
    await gesture({
      id: `move-selection-of-${n}${among ? `-into-${among}` : ''}`,
      what: `Drop ${n} selected blocks under a block with ${among} children`,
      reps: 3,
      undo: 1,
      run: () => moveBlocksTo(repo, selected, {parentId: target, position: {kind: 'last'}}),
      landed: () => isUnder(selected, target),
    })
  }

  const places = [await note('Here'), await note('There')]
  await gesture({
    id: 'focus-move',
    what: 'Move focus to another block',
    prepare: rep => places[rep % 2],
    run: focusOn,
    landed: isFocused,
  })
  await gesture({
    id: 'focus-editor',
    what: 'Open the editor on another block, caret at its start',
    prepare: rep => places[rep % 2],
    run: id => focusBlock(panel, id, {edit: true, renderScopeId: surface.renderScopeId, selection: {start: 0}}),
    landed: async id => await isFocused(id) && (await panelProperty(editorSelection.name)).includes(id),
  })
  const [first, second] = (await list(2)).ids
  await focusBlock(panel, second, {edit: true, renderScopeId: surface.renderScopeId})
  await gesture({
    id: 'indent-while-editing',
    what: 'Tab on the block being edited',
    undo: 1,
    run: () => act(actions.indentBlock, second),
    landed: () => isUnder([second], first),
  })
})

export default writes

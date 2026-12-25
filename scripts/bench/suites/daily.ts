/** What a day of use writes, with the typical page and a daily note open side by
 *  side: moving about in the panels, restructuring, dating and reviewing, the
 *  app's own record of itself, and an agent's commands arriving meanwhile.
 *
 *  Leaves out what `fanout` measures: edits, new rows, todos, focus within a
 *  panel, scrolling, sync. Every repetition starts from the same blocks, by
 *  undoing the one before it.
 *
 *  `emptyTxs` counts transactions that changed no row, and `repeatedReads` reads
 *  outside a transaction that ask what the same repetition had already asked. */

import {ChangeScope} from '@/data/api'
import type {Block} from '@/data/block.js'
import {
  activePanelIdProp, editorSelection, focusBlock, focusedBlockLocationProp, storeEditorSelectionIfFocused, topLevelBlockIdProp,
} from '@/data/properties.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {createSharedBlockActions, type BlockAction} from '@/shortcuts/blockActions.js'
import type {ActionTrigger, BlockShortcutDependencies} from '@/shortcuts/types.js'
import {panelRenderScopeId} from '@/utils/renderScope.js'
import type {MeasureOptions, Probe} from '../core/measure.js'
import type {SqlProbe} from '../core/sqlProbe.js'
import type {Bench, Suite} from '../core/suite.js'
import {withRepo} from '../fixture/graph.js'
import {installDom} from './fanout/dom.js'
import {appProbe, countRenderWork, ensureDrawn} from './fanout/openPages.js'
import {RerunProbe} from './fanout/rerunProbe.js'

const ROWS_PER_PANEL = 40
/** Blocks in an agent's reply, and in what it appends. */
const REPLY = 60
const REPORT = 100

const TRIGGER = {type: 'bench'} as unknown as ActionTrigger

/** Transactions that wrote nothing. Sees none of `UiEphemeral`'s, whose rows are
 *  not journaled. */
const emptyTxProbe = (db: TestDb['db']): Probe => {
  let last = 0
  let transactions: {description: string | null; rows: number}[] = []
  return {
    async start() { last = (await db.get<{n: number}>('SELECT COALESCE(MAX(rowid), 0) AS n FROM command_events')).n },
    async stop() {
      transactions = await db.getAll(`
        SELECT description, (SELECT count(*) FROM row_events r WHERE r.tx_id = c.tx_id) AS rows FROM command_events c
         WHERE c.rowid > ? AND c.scope <> ? ORDER BY c.rowid`, [last, ChangeScope.UiEphemeral])
      return {emptyTxs: transactions.filter(({rows}) => rows === 0).length}
    },
    explain: () => transactions.map(({description, rows}) => `transaction rows=${rows}  ${description}`),
  }
}

/** Set up after the `RerunProbe`, whose listener it passes every read on to. */
const repeatedReadsProbe = (sql: SqlProbe): Probe => {
  const {onRead} = sql
  let [asked, repeated] = [new Set<string>(), 0]
  sql.onRead = (statement, params) => {
    const read = JSON.stringify([statement.sql, params])
    if (asked.has(read)) repeated++
    asked.add(read)
    onRead?.(statement, params)
  }
  return {
    start: () => { [asked, repeated] = [new Set(), 0] },
    stop: () => ({repeatedReads: repeated}),
  }
}

type Gesture<T, R> = Pick<MeasureOptions<T>, 'id' | 'what' | 'prepare' | 'steady'> & {
  /** Whether the repetition takes an undo to put back. */
  undo?: boolean
  run: (prepared: T) => R
  /** `result` is what `run` gave: the evidence for a gesture that leaves the
   *  blocks as they were. */
  landed: (prepared: T, result: Awaited<R>) => Promise<boolean>
}

/** An outline of `blocks` blocks, sections of five with a link in each. */
const outline = (title: string, blocks: number): string => Array.from({length: blocks}, (_, n) =>
  n % 5 === 0 ? `- ${title} ${n}: **findings**` : `  - ${title} ${n}, ${n % 5 === 1 ? 'see [[Area 2]]' : 'nothing new here'}`).join('\n')

const measureDay = async ({blocks, run}: Bench, calls: Probe): Promise<void> => withRepo({blocks, observer: true}, async opened => {
  const {db, repo, sql, probes, manifest: {workspaceId, typicalPage, days, upcoming, agent, page: elsewhere}} = opened
  // They load app modules, which may happen only once the DOM is installed.
  const {mountApp} = await import('./fanout/mountApp.js')
  const {crossPanelFocus} = await import('@/plugins/spatial-navigation/actions.js')
  const {referenceDateAdapter} = await import('@/plugins/daily-notes/referenceDateAdapter.js')
  const {applySrsReschedulePlan, planSrsReschedule, srsBlockDateAdapter} = await import('@/plugins/srs-rescheduling/index.js')
  const {srsNextReviewDateProp} = await import('@/plugins/srs-rescheduling/schema.js')
  const {SrsSignal} = await import('@/plugins/srs-rescheduling/scheduler.js')
  const {writeInteractionSample} = await import('@/plugins/interaction-metrics/record.js')
  const {createAgentRuntimeContext, executeCommand} = await import('@/plugins/agent-runtime/commands.js')
  const {activatePanelRow, deletePanelRow} = await import('@/utils/panelLayoutProjection.js')
  const {navigate} = await import('@/utils/navigation.js')

  const [today, todayId] = days[days.length - 1]
  const reruns = new RerunProbe(repo, sql)
  const app = await mountApp(repo, workspaceId, [typicalPage, todayId], async () => {})
  const settle = () => app.settle(() => reruns.busy())
  await settle()
  // Some of a page's rows and margins wait for a timer before they mount.
  await new Promise(resolve => setTimeout(resolve, 1000))
  await settle()
  ensureDrawn([typicalPage, todayId], 'daily')
  const watching = [...probes, reruns, calls, appProbe(repo, app), emptyTxProbe(db), repeatedReadsProbe(sql)]

  let undone = true
  const takeBack = async () => {
    if (!undone && !await repo.undo()) throw new Error('Nothing to undo')
    undone = true
  }
  const gesture = async <T = void, R = unknown>({undo = false, prepare, run: act, landed, ...options}: Gesture<T, R>): Promise<void> => {
    let result: Awaited<R>
    const ran = await run<T>({
      ...options, reps: 4, warmup: 1, settle, probes: watching,
      prepare: async rep => {
        await takeBack()
        return await prepare?.(rep) as T
      },
      run: async prepared => { result = await act(prepared) },
      landed: async prepared => {
        undone = !undo
        return landed(prepared, result)
      },
    })
    if (ran) {
      await takeBack()
      await settle()
    }
  }

  const [left, right] = app.panels
  const session = repo.block(left.peek()!.parentId!)
  const rowsOf = async (parentId: string): Promise<string[]> => (await db.getAll<{id: string}>(
    'SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0 AND is_field_form IS NULL ORDER BY order_key, id', [parentId])).map(({id}) => id)
  const open = async (id: string): Promise<Block> => { await repo.load(id); return repo.block(id) }
  const stored = async (id: string) => {
    const row = await db.get<{content: string; parent_id: string; properties_json: string}>(
      'SELECT content, parent_id, properties_json FROM blocks WHERE id = ? AND deleted = 0', [id])
    return {...row, properties: JSON.parse(row.properties_json) as Record<string, unknown>}
  }
  const isActive = async (panelId: string) => (await stored(session.id)).properties[activePanelIdProp.name] === panelId
  const activate = (panel: Block) => activatePanelRow(repo, session.id, panel.id)

  const [section] = await rowsOf(typicalPage)
  const notes = await rowsOf(section)
  const [dated, note, , above, below] = await Promise.all(notes.slice(0, 5).map(open))
  const renderScopeId = panelRenderScopeId(left.id, typicalPage)

  // ── Panels ──

  await gesture({
    id: 'activate-same-panel',
    what: 'Press in the panel that is active already',
    prepare: async () => { await activate(left) },
    run: () => activate(left),
    landed: async (_, activated) => activated === true && await isActive(left.id),
  })
  await gesture({
    id: 'activate-other-panel',
    what: 'Press in the other panel',
    prepare: async () => { await activate(left) },
    run: () => activate(right),
    landed: () => isActive(right.id),
  })
  const [first] = await rowsOf(todayId)
  await gesture({
    id: 'focus-other-panel',
    what: 'Move focus with the keyboard into the other panel',
    prepare: async () => {
      await activate(left)
      await focusBlock(left, note.id, {renderScopeId})
    },
    run: () => crossPanelFocus(left, right.id, {blockId: first, renderScopeId: panelRenderScopeId(right.id, todayId)}),
    landed: async () => JSON.stringify((await stored(right.id)).properties[focusedBlockLocationProp.name]).includes(first),
  })
  await gesture<number, unknown>({
    id: 'store-caret',
    what: 'Store where the caret is in the focused block, as each pause in moving it does',
    prepare: async rep => {
      // Not opened for editing: the editor would store its own caret, on a timer.
      await focusBlock(left, note.id, {renderScopeId})
      return rep + 1
    },
    run: start => storeEditorSelectionIfFocused(left, {blockId: note.id, start}, renderScopeId),
    landed: async start => JSON.stringify((await stored(left.id)).properties[editorSelection.name]).includes(`"start":${start}`),
  })

  const panelsShowing = async (blockId: string): Promise<string[]> => (await db.getAll<{id: string}>(`
    WITH RECURSIVE tree(id) AS (
      SELECT ? UNION ALL SELECT b.id FROM tree JOIN blocks b ON b.parent_id = tree.id WHERE b.deleted = 0
    ) SELECT b.id FROM tree JOIN blocks b USING (id) WHERE json_extract(b.properties_json, ?) = ?`,
  [session.id, `$."${topLevelBlockIdProp.name}"`, blockId])).map(({id}) => id)
  const closeSide = async () => { for (const id of await panelsShowing(elsewhere)) await deletePanelRow(repo, id) }
  const openSide = () => navigate(repo, {target: 'sidebar-stack', blockId: elsewhere, workspaceId, sourcePanelId: right.id})
  await gesture({
    id: 'open-side-panel',
    what: 'Shift+click a link: the page opens in a stack at the side',
    prepare: closeSide,
    run: openSide,
    landed: async () => (await panelsShowing(elsewhere)).length === 1,
  })
  await closeSide()
  await gesture({
    id: 'close-side-panel',
    what: 'Close that panel',
    prepare: openSide,
    run: closeSide,
    landed: async () => (await panelsShowing(elsewhere)).length === 0,
  })
  const goBackTo = async (right: string): Promise<void> => {
    window.history.replaceState(null, '', `#${[workspaceId, typicalPage, right].join('/')}`)
    // Browsers raise it beside the `hashchange` that happy-dom raises above.
    window.dispatchEvent(new PopStateEvent('popstate'))
    const deadline = performance.now() + 10_000
    while ((await panelsShowing(right)).length === 0) {
      if (performance.now() > deadline) throw new Error('The URL was not applied')
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  }
  await gesture({
    id: 'layout-from-url',
    what: 'Go back to a URL with another page in the second panel',
    prepare: () => goBackTo(todayId),
    run: () => goBackTo(elsewhere),
    landed: async () => (await panelsShowing(elsewhere)).length === 1,
  })
  await goBackTo(todayId)

  // ── Blocks of the page on screen ──

  const actions = createSharedBlockActions({repo})
  const act = async (action: BlockAction, block: Block) => {
    await action.handler({
      block, uiStateBlock: left, scopeRootId: typicalPage, scopeRootForcesOpen: true, renderScopeId,
      propertyDisplay: {childBacked: true, workspace: 'inherit', panel: 'inherit'},
    } as BlockShortcutDependencies, TRIGGER)
  }
  const isUnder = async (block: Block, parentId: string) => (await stored(block.id)).parent_id === parentId
  const places = async () => (await rowsOf(section)).filter(id => id === above.id || id === below.id)
  await gesture({
    id: 'indent',
    what: 'Tab on a row on screen',
    undo: true,
    run: () => act(actions.indentBlock, below),
    landed: () => isUnder(below, above.id),
  })
  await gesture({
    id: 'outdent',
    what: 'Shift+Tab on a row on screen',
    undo: true,
    run: () => act(actions.outdentBlock, below),
    landed: () => isUnder(below, typicalPage),
  })
  await gesture({
    id: 'move-up',
    what: 'Move a row on screen one place up',
    undo: true,
    run: () => act(actions.moveBlockUp, below),
    landed: async () => (await places())[0] === below.id,
  })
  await gesture<string, unknown>({
    id: 'undo-edit',
    what: 'Undo a change to the text of a row on screen',
    prepare: async rep => {
      const before = note.peek()!.content
      await note.setContent(`To undo ${rep}`)
      return before
    },
    run: () => repo.undo(),
    landed: async before => (await stored(note.id)).content === before,
  })
  const [otherDay] = days[days.length - 9]
  await gesture({
    id: 'set-date',
    what: 'Pick another day for the date a row on screen links',
    undo: true,
    run: () => referenceDateAdapter.setIso(dated, otherDay),
    landed: async () => (await stored(dated.id)).content.includes(otherDay),
  })

  const {id: cardId} = await db.get<{id: string}>(`
    SELECT b.id FROM blocks b JOIN blocks p ON p.id = b.parent_id JOIN blocks s ON s.id = p.id OR s.id = p.parent_id
     WHERE s.parent_id = ? AND b.deleted = 0 AND json_extract(b.properties_json, ?) IS NOT NULL ORDER BY b.order_key LIMIT 1`,
  [typicalPage, `$."${srsNextReviewDateProp.name}"`])
  const card = await open(cardId)
  const [dueIso, dueId] = upcoming[11]
  const isDue = async () => (await stored(cardId)).properties[srsNextReviewDateProp.name] === dueId
  await gesture({
    id: 'card-set-date',
    what: 'Pick another day for a card on screen to come up',
    undo: true,
    run: () => srsBlockDateAdapter.setIso(card, dueIso),
    landed: isDue,
  })
  await gesture({
    id: 'card-review',
    what: 'Grade a card on screen, which reschedules it',
    undo: true,
    run: async () => {
      const plan = await planSrsReschedule(card, SrsSignal.GOOD)
      // The plan takes its days from the clock and a random spread.
      return plan && applySrsReschedulePlan(card, {...plan, reviewedIso: today, nextReviewIso: dueIso})
    },
    landed: isDue,
  })

  await gesture({
    id: 'metrics-sample',
    what: 'Store one more sample of this session’s own timings',
    run: () => writeInteractionSample(repo, workspaceId),
    landed: async (_, sample) => typeof sample === 'string',
  })

  // ── An agent's commands ──

  const context = createAgentRuntimeContext({repo, runtime: repo.facetRuntime!, safeMode: false})
  const command = (body: Record<string, unknown>) =>
    executeCommand({commandId: 'bench', contributorId: agent, ...body} as Parameters<typeof executeCommand>[0], context)
  const under = async (parentId: string, text: string) => (await db.get<{n: number}>(
    `WITH RECURSIVE tree(id, content) AS (
       SELECT b.id, b.content FROM blocks b WHERE b.parent_id = ? AND b.deleted = 0
       UNION ALL SELECT b.id, b.content FROM tree JOIN blocks b ON b.parent_id = tree.id WHERE b.deleted = 0
     ) SELECT count(*) AS n FROM tree WHERE content LIKE ? || '%'`, [parentId, text])).n
  const [distant] = await rowsOf(elsewhere)

  for (const [where, id] of [['on-screen', note.id], ['elsewhere', distant]] as const) {
    await gesture<string, unknown>({
      id: `agent-update-${where}`,
      what: `update-block: a first edit, giving new text to a block ${where === 'on-screen' ? 'on screen' : 'no open page shows'}`,
      undo: true,
      prepare: async rep => `Rewritten ${rep}`,
      run: content => command({type: 'update-block', id, content}),
      landed: async content => (await stored(id)).content === content,
    })
  }
  await gesture({
    id: 'agent-update-same',
    what: 'update-block with the text the block has',
    prepare: async () => note.peek()!.content,
    run: content => command({type: 'update-block', id: note.id, content}),
    landed: async (content, block) => (block as {id?: string} | undefined)?.id === note.id && (await stored(note.id)).content === content,
  })
  await gesture({
    id: 'agent-create-block',
    what: 'create-block under the open daily note',
    undo: true,
    run: () => command({type: 'create-block', parentId: todayId, position: 'last', data: {content: 'Created by an agent'}}),
    landed: async () => await under(todayId, 'Created by an agent') === 1,
  })
  const reply = (blocks: number, final = false) => command({
    type: 'reconcile-markdown-subtree', parentId: first, key: 'bench', markdown: outline('Reply', blocks), final, undoable: true,
  })
  await gesture({
    id: `agent-reply-${REPLY}`,
    what: `reconcile-markdown-subtree: an agent's untagged reply of ${REPLY} blocks under a row on screen`,
    undo: true,
    run: () => reply(REPLY, true),
    landed: async () => await under(first, 'Reply') === REPLY,
  })
  await reply(REPLY - 1)
  await settle()
  await gesture({
    id: 'agent-reply-grows',
    what: `The same command again as the reply grows from ${REPLY - 1} blocks to ${REPLY}`,
    undo: true,
    run: () => reply(REPLY),
    landed: async () => await under(first, 'Reply') === REPLY,
  })
  await gesture({
    id: 'agent-reply-same',
    what: `The same command again with nothing new in its ${REPLY - 1} blocks`,
    run: () => reply(REPLY - 1),
    landed: async (_, written) =>
      (written as {ids?: string[]} | undefined)?.ids?.length === REPLY - 1 && await under(first, 'Reply') === REPLY - 1,
  })
  await gesture({
    id: `agent-append-${REPORT}`,
    what: `append-markdown: ${REPORT} blocks at the end of a page not open`,
    undo: true,
    run: () => command({type: 'append-markdown', target: elsewhere, markdown: outline('Report', REPORT)}),
    landed: async () => await under(elsewhere, 'Report') === REPORT,
  })
  await gesture({
    id: 'agent-comment',
    what: 'add-comment on a passage of a row on screen',
    undo: true,
    // The references of the new blocks, written after them, land while the
    // comment pills reload or just after.
    steady: count => !/^(cache\.|handles\.|changed\[|unchanged\[)/.test(count),
    run: () => command({type: 'add-comment', target: note.id, quote: note.peek()!.content.slice(0, 7), content: 'Is this right?'}),
    landed: async () => (await db.get<{n: number}>(`SELECT count(*) AS n FROM blocks WHERE content = 'Is this right?' AND deleted = 0`)).n === 1,
  })

  app.unmount()
})

const daily: Suite = async bench => {
  const removeDom = await installDom({rowsPerPanel: ROWS_PER_PANEL})
  try {
    const {calls, stop} = await countRenderWork()
    try {
      await measureDay(bench, calls)
    } finally {
      stop()
    }
  } finally {
    await removeDom()
  }
}

export default daily

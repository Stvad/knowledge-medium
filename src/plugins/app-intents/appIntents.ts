/**
 * PWA-shortcut and Web Share Target dispatcher.
 *
 * The manifest exposes URL surfaces that land back in the SPA:
 *   - shortcuts                  → `./?intent=new-daily-block`
 *                                 `./?intent=open-picker`
 *                                 `./?intent=quick-find`
 *   - share_target action        → `./?intent=share&title=…&text=…&url=…`
 *   - note_taking.new_note_url   → `./?intent=new-daily-block`
 *
 * `new-daily-block` and `share` drop the user into a blank or freshly-created
 * block on today's daily note (the share-target variant pre-fills
 * it with the shared payload, once the user confirms it); we delegate to
 * `appendTodayDailyBlockInStack` so the UX matches Ctrl+Shift+N,
 * except that `new-daily-block` reuses a blank block already at the note's end. `open-picker` and `quick-find` run the same registered
 * actions the keyboard / header affordances do, by id via
 * `runActionById` — no cross-plugin event names — so the launcher
 * entry points are 1:1 with the in-app affordances.
 *
 * The dispatcher runs once per page load (module-level `consumed`
 * flag), fired by `appIntentsBootstrapEffect` once the workspace's
 * UI-state and layout-session blocks are resolvable. It strips the
 * consumed query params via `history.replaceState` so reloads (or a
 * later share landing on the same tab) don't replay the intent.
 *
 * Lives in its own plugin (rather than inside daily-notes) because
 * the intent surface is a property of the app shell, not of daily
 * notes — when future intents resolve to a different target
 * (e.g. an "open last panel" or a tag-quick-add flow) they can grow
 * here without daily-notes owning them all.
 */
import type { Block } from '@/data/block'
import type { Repo } from '@/data/repo'
import { gestureFailureMessage } from '@/data/workspaceBinding.js'
import {
  appendTodayDailyBlockInStack,
  canAppendTodayDailyBlock,
  OPEN_DAILY_NOTE_PICKER_ACTION_ID,
} from '@/plugins/daily-notes'
import { QUICK_FIND_ACTION_ID } from '@/plugins/quick-find'
import { runActionById } from '@/shortcuts/runAction.js'
import { showError } from '@/utils/toast.js'

const INTENT_PARAMS = ['intent', 'title', 'text', 'url'] as const

/** Asks the user whether to add shared content to today's note. Any website can
 *  navigate to the share URL, so landing on it is not consent. */
export type ConfirmSharedContent = (content: string) => Promise<boolean>

let consumed = false

/** Run a global action by id for a UI-only intent. The matching plugin
 *  may be disabled — then the action isn't registered and
 *  `runActionById` throws — so swallow + log: a launcher entry for a
 *  disabled feature should be a no-op, not a crash. */
const runAppIntentAction = (actionId: string): void => {
  try {
    const result = runActionById(actionId, new CustomEvent('app-intent'))
    void Promise.resolve(result).catch(error => {
      console.error(`[app-intents] action ${actionId} failed`, error)
    })
  } catch (error) {
    console.error(`[app-intents] action ${actionId} unavailable`, error)
  }
}

/** Test-only: reset the module-level "already handled this load" flag. */
export const __resetAppIntentForTesting = (): void => {
  consumed = false
}

const stripIntentParams = (): void => {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  let changed = false
  for (const param of INTENT_PARAMS) {
    if (url.searchParams.has(param)) {
      url.searchParams.delete(param)
      changed = true
    }
  }
  if (!changed) return
  window.history.replaceState(null, '', url.toString())
}

/** Combine the Web Share API's title/text/url fields into a single
 *  block-content string. Skips empty parts, and dedupes when the
 *  same value lands in multiple fields — Android Chrome puts a
 *  shared URL into `text` (not `url`) when the source page omits
 *  the `url` share field, so naive concatenation would emit it
 *  twice. Joins with newlines; the block editor handles multi-line
 *  content. */
export const formatSharedContent = (
  title: string | null,
  text: string | null,
  url: string | null,
): string => {
  const parts: string[] = []
  const seen = new Set<string>()
  const push = (value: string | null) => {
    if (!value) return
    if (seen.has(value)) return
    seen.add(value)
    parts.push(value)
  }
  push(title)
  push(text)
  push(url)
  return parts.join('\n')
}

export const consumeAppIntent = async (
  repo: Repo,
  workspaceId: string,
  layoutSessionBlock: Block,
  confirmSharedContent: ConfirmSharedContent,
): Promise<void> => {
  if (consumed) return
  if (typeof window === 'undefined') return

  const params = new URLSearchParams(window.location.search)
  const intent = params.get('intent')
  const title = params.get('title')
  const text = params.get('text')
  const sharedUrl = params.get('url')
  const hasShareFields = title !== null || text !== null || sharedUrl !== null

  const isShare = intent === 'share' || hasShareFields
  const isNewBlock = intent === 'new-daily-block'
  const isOpenPicker = intent === 'open-picker'
  const isQuickFind = intent === 'quick-find'
  if (!isShare && !isNewBlock && !isOpenPicker && !isQuickFind) return

  // Flip the module-level guard BEFORE awaiting so a re-entrant
  // call (e.g. React strict-mode double-invoke of the bootstrap
  // effect) doesn't dispatch the same intent twice. We do NOT
  // strip the URL params here — that has to wait until we know
  // the dispatch actually produced a block, otherwise a no-op
  // (read-only mode, missing workspace) or a thrown mutator would
  // silently drop the shared payload with no way to recover.
  consumed = true

  // UI-only intents run their registered action. No data to lose,
  // so we strip the URL params unconditionally.
  if (isOpenPicker) {
    runAppIntentAction(OPEN_DAILY_NOTE_PICKER_ACTION_ID)
    stripIntentParams()
    return
  }
  if (isQuickFind) {
    runAppIntentAction(QUICK_FIND_ACTION_ID)
    stripIntentParams()
    return
  }

  const content = isShare ? formatSharedContent(title, text, sharedUrl) : undefined
  // Asked only when the write can happen; otherwise the dispatch below no-ops and
  // leaves the params for a retry.
  if (content !== undefined && canAppendTodayDailyBlock(repo) && !await confirmSharedContent(content)) {
    stripIntentParams()
    return
  }

  // Only strip on a successful dispatch. On a no-op or a refusal, leave
  // the params so a reload (which resets `consumed`) can retry once
  // the read-only / no-workspace condition has been resolved.
  try {
    const dispatched = await appendTodayDailyBlockInStack(repo, workspaceId, layoutSessionBlock, {content, reuseBlank: isNewBlock && !isShare})
    if (dispatched !== null) stripIntentParams()
    else showError("Nothing was added to today's note: this workspace is read-only.")
  } catch (error) {
    console.error('[app-intents] could not add to today\'s note', error)
    showError(`Could not finish adding to today's note. ${gestureFailureMessage(error)}`, {duration: 15_000})
  }
}

/** A write-ahead journal of editor text, and its replay on the next load.
 *
 *  The page going away kills a write in flight (a reload or tab close tears the
 *  database worker down mid-transaction), and the editor has no later moment to
 *  save from. So an editor write journals its text synchronously before it
 *  starts, and drops the entry once the text is stored: whatever a dead page
 *  left journaled is text it may not have stored.
 *
 *  Each entry has its own key, so no tab ever rewrites another tab's entry:
 *  saving or dropping one block's text touches only that block's key.
 *
 *  Replay drops an entry its block already holds. With `autoWrite` it writes an
 *  entry over one of the contents it was typed on; the caller grants that only
 *  when no other device can have changed the block since, because a load can
 *  run before sync brings newer text, and writing then would upload the old text
 *  over it. Every other entry goes to the caller to show the user, and stays
 *  journaled until the caller drops it, so text is lost only when the user lets
 *  it go. */
import { clientLocalSettings } from '@/utils/ClientLocalSettings'
import { ChangeScope, DeletedConflictError } from './api'
import type { Repo } from './repo'

/** Text an editor shows that its block does not store yet. `bases` are the
 *  stored contents it was typed over: what the editor last saw stored, and the
 *  write it has in flight. */
export interface PendingEditorText {
  blockId: string
  workspaceId: string
  /** Who typed it: only they replay it, on a browser profile shared by two
   *  accounts of one workspace. */
  userId: string
  content: string
  bases: readonly string[]
}

export interface JournaledEditorText extends PendingEditorText {
  journaledAt: number
}

const KEY_PREFIX = 'km:pending-editor-text:'

const keyOf = (entry: Pick<PendingEditorText, 'userId' | 'workspaceId' | 'blockId'>): string =>
  KEY_PREFIX + JSON.stringify([entry.userId, entry.workspaceId, entry.blockId])

const isEntry = (value: unknown): value is JournaledEditorText => {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry.blockId === 'string' &&
    typeof entry.workspaceId === 'string' &&
    typeof entry.userId === 'string' &&
    typeof entry.content === 'string' &&
    typeof entry.journaledAt === 'number' &&
    Array.isArray(entry.bases) &&
    entry.bases.every(base => typeof base === 'string')
}

const readEntry = (key: string): JournaledEditorText | null => {
  const value = clientLocalSettings.get<unknown>(key, null)
  return isEntry(value) && keyOf(value) === key ? value : null
}

export const readPendingEditorJournal = (): JournaledEditorText[] =>
  clientLocalSettings.keys()
    .filter(key => key.startsWith(KEY_PREFIX))
    .flatMap(key => readEntry(key) ?? [])

/** The newest text for a block replaces an older one. */
export const journalEditorText = (entry: PendingEditorText, now = Date.now()): void =>
  clientLocalSettings.set(keyOf(entry), {...entry, journaledAt: now} satisfies JournaledEditorText)

/** Drops `entry` unless its block's key has since been given newer text. */
export const dropJournaledEditorText = (entry: PendingEditorText): void => {
  const key = keyOf(entry)
  if (readEntry(key)?.content === entry.content) clientLocalSettings.remove(key)
}

/** Store `entry.content` through `write`, journaled until it is stored.
 *  Resolves whether it was: a deleted block refuses the text, and the entry
 *  stays for the caller to show and drop. `write` starts synchronously, so it
 *  reaches the write lock in call order. */
export const writeJournaled = async (
  entry: PendingEditorText,
  write: () => Promise<void>,
): Promise<boolean> => {
  journalEditorText(entry)
  try {
    await write()
  } catch (err) {
    if (err instanceof DeletedConflictError) return false
    throw err
  }
  dropJournaledEditorText(entry)
  return true
}

/** Settle the signed-in user's journaled text for `workspaceId`: drop what its
 *  block holds, write the rest when `autoWrite` allows, and hand each entry it
 *  does not write (or fails to) to `handBack`, which drops it with
 *  `dropJournaledEditorText` once the user is done with it. */
export const replayPendingEditorJournal = async (
  repo: Repo,
  workspaceId: string,
  handBack: (entry: JournaledEditorText) => void,
  {autoWrite}: {autoWrite: boolean},
): Promise<void> => {
  for (const entry of readPendingEditorJournal()) {
    if (entry.workspaceId !== workspaceId || entry.userId !== repo.user.id) continue
    let written = false
    try {
      written = await repo.tx(async tx => {
        const row = await tx.get(entry.blockId)
        if (!row || row.deleted || row.workspaceId !== workspaceId) return false
        if (row.content === entry.content) return true
        if (!autoWrite || !entry.bases.includes(row.content)) return false
        await tx.update(entry.blockId, {content: entry.content})
        return true
      }, {
        scope: ChangeScope.BlockDefault,
        description: 'restore text typed before the page closed',
        // Recovered text is not the new session's first edit to undo.
        skipUndo: true,
      })
    } catch (err) {
      console.warn('[pending-editor-journal] could not replay an entry:', err)
    }
    if (written) dropJournaledEditorText(entry)
    else handBack(entry)
  }
}

/** A write-ahead journal of editor text, and its replay on the next load.
 *
 *  The page going away kills a write in flight (a reload or tab close tears the
 *  database worker down mid-transaction), and the editor has no later moment to
 *  save from. So an editor write journals its text synchronously before it
 *  starts, and drops the entry once the text is stored: whatever a dead page
 *  left journaled is text it may not have stored.
 *
 *  Every write gets an entry of its own, under its own key, that nothing but its
 *  own completion or the user's handling of it removes. No write, tab or
 *  replay ever rewrites or moves another's entry.
 *
 *  Replay drops an entry its block already holds, and one a later entry for its
 *  block was typed over (the later one carries its text). With `autoWrite` it
 *  writes an entry over one of the contents it was typed on; the caller grants
 *  that only when no other device can have changed the block since, because a
 *  load can run before sync brings newer text, and writing then would upload
 *  the old text over it. Every other entry goes to the caller to show the user,
 *  and stays journaled until the caller drops it, so text is lost only when the
 *  user lets it go. */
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
  id: string
  /** When it was journaled, and its order among entries journaled in the same
   *  millisecond on this page. */
  journaledAt: number
  seq: number
}

const KEY_PREFIX = 'km:pending-editor-text:'

const keyOf = (entry: Pick<JournaledEditorText, 'id'>): string => KEY_PREFIX + entry.id

const isEntry = (value: unknown): value is JournaledEditorText => {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry.id === 'string' &&
    typeof entry.blockId === 'string' &&
    typeof entry.workspaceId === 'string' &&
    typeof entry.userId === 'string' &&
    typeof entry.content === 'string' &&
    typeof entry.journaledAt === 'number' &&
    typeof entry.seq === 'number' &&
    Array.isArray(entry.bases) &&
    entry.bases.every(base => typeof base === 'string')
}

const readEntry = (key: string): JournaledEditorText | null => {
  const value = clientLocalSettings.get<unknown>(key, null)
  return isEntry(value) && keyOf(value) === key ? value : null
}

/** Oldest first. */
export const readPendingEditorJournal = (): JournaledEditorText[] =>
  clientLocalSettings.keys()
    .filter(key => key.startsWith(KEY_PREFIX))
    .flatMap(key => readEntry(key) ?? [])
    .sort((a, b) => a.journaledAt - b.journaledAt || a.seq - b.seq)

let lastSeq = 0

export const journalEditorText = (entry: PendingEditorText, now = Date.now()): JournaledEditorText => {
  lastSeq += 1
  const journaled: JournaledEditorText = {...entry, id: crypto.randomUUID(), journaledAt: now, seq: lastSeq}
  clientLocalSettings.set(keyOf(journaled), journaled)
  return journaled
}

export const dropJournaledEditorText = (entry: Pick<JournaledEditorText, 'id'>): void =>
  clientLocalSettings.remove(keyOf(entry))

/** Store `entry.content` through `write`, journaled until it is stored.
 *  Resolves `null` once stored; text a deleted block refuses resolves to its
 *  entry, for the caller to show and then drop. `write` starts synchronously,
 *  so it reaches the write lock in call order. */
export const writeJournaled = async (
  entry: PendingEditorText,
  write: () => Promise<void>,
): Promise<JournaledEditorText | null> => {
  const journaled = journalEditorText(entry)
  try {
    await write()
  } catch (err) {
    if (err instanceof DeletedConflictError) return journaled
    throw err
  }
  dropJournaledEditorText(journaled)
  return null
}

const sameBlock = (a: JournaledEditorText, b: JournaledEditorText): boolean =>
  a.blockId === b.blockId && a.workspaceId === b.workspaceId && a.userId === b.userId

/** Settle the signed-in user's journaled text for `workspaceId`: drop what its
 *  block holds or a later entry was typed over, write the rest when `autoWrite`
 *  allows, and hand each entry it does not write (or fails to) to `handBack`,
 *  which drops it with `dropJournaledEditorText` once the user is done with it. */
export const replayPendingEditorJournal = async (
  repo: Repo,
  workspaceId: string,
  handBack: (entry: JournaledEditorText) => void,
  {autoWrite}: {autoWrite: boolean},
): Promise<void> => {
  const entries = readPendingEditorJournal()
    .filter(entry => entry.workspaceId === workspaceId && entry.userId === repo.user.id)
  for (const [index, entry] of entries.entries()) {
    const supersededBy = entries.slice(index + 1)
      .find(later => sameBlock(later, entry) && later.bases.includes(entry.content))
    if (supersededBy) {
      dropJournaledEditorText(entry)
      continue
    }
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

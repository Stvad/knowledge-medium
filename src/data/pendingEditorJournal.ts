/** The synchronous record of editor text a dying page could not store, and its
 *  replay on the next load. Why it exists: `@/data/pendingEditorContent`.
 *
 *  Replay writes an entry only over one of the contents it was typed on. A block
 *  that changed meanwhile (another device, another tab) or was deleted keeps
 *  what it has, and the entry comes back to the caller to show the user. An
 *  entry is dropped only after it was written or handed back, so a load that
 *  dies mid-replay replays it again. */
import { ChangeScope } from './api'
import type { PendingEditorText } from './pendingEditorContent'
import type { Repo } from './repo'

const JOURNAL_KEY = 'km:pending-editor-text'

const isEntry = (value: unknown): value is PendingEditorText => {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry.blockId === 'string' &&
    typeof entry.workspaceId === 'string' &&
    typeof entry.userId === 'string' &&
    typeof entry.content === 'string' &&
    Array.isArray(entry.bases) &&
    entry.bases.every(base => typeof base === 'string')
}

export const readPendingEditorJournal = (): PendingEditorText[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(JOURNAL_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(isEntry) : []
  } catch {
    return []
  }
}

const writeJournal = (entries: readonly PendingEditorText[]): void => {
  try {
    if (entries.length === 0) localStorage.removeItem(JOURNAL_KEY)
    else localStorage.setItem(JOURNAL_KEY, JSON.stringify(entries))
  } catch (err) {
    console.warn('[pending-editor-journal] could not write the journal:', err)
  }
}

const sameEntry = (a: PendingEditorText, b: PendingEditorText): boolean =>
  a.blockId === b.blockId && a.workspaceId === b.workspaceId && a.userId === b.userId && a.content === b.content

/** One entry per block: the newest text replaces an older one. */
export const journalEditorText = (entry: PendingEditorText): void =>
  writeJournal([
    ...readPendingEditorJournal().filter(old =>
      old.blockId !== entry.blockId || old.workspaceId !== entry.workspaceId || old.userId !== entry.userId),
    entry,
  ])

export const dropJournaledEditorText = (entry: PendingEditorText): void => {
  const entries = readPendingEditorJournal()
  const kept = entries.filter(old => !sameEntry(old, entry))
  if (kept.length !== entries.length) writeJournal(kept)
}

/** Write the signed-in user's journaled text for `workspaceId` to its blocks.
 *  Returns the entries it could not write. */
export const replayPendingEditorJournal = async (
  repo: Repo,
  workspaceId: string,
): Promise<PendingEditorText[]> => {
  const unwritten: PendingEditorText[] = []
  for (const entry of readPendingEditorJournal()) {
    if (entry.workspaceId !== workspaceId || entry.userId !== repo.user.id) continue
    const written = await repo.tx(async tx => {
      const row = await tx.get(entry.blockId)
      if (!row || row.deleted || row.workspaceId !== workspaceId) return false
      if (row.content === entry.content) return true
      if (!entry.bases.includes(row.content)) return false
      await tx.update(entry.blockId, {content: entry.content})
      return true
    }, {scope: ChangeScope.BlockDefault, description: 'restore text typed before the page closed'})
    if (!written) unwritten.push(entry)
    dropJournaledEditorText(entry)
  }
  return unwritten
}

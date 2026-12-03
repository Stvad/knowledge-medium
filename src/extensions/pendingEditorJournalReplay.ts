/** Writes editor text journaled by a page that closed before storing it
 *  (`@/data/pendingEditorJournal`), once per workspace load, and shows the
 *  user any it could not write. */
import { replayPendingEditorJournal } from '@/data/pendingEditorJournal'
import { showUnsavedEditorText } from '@/components/unsavedEditorText'
import { appEffectsFacet, type AppEffect } from './core'

const replayEffect: AppEffect = {
  id: 'core.pending-editor-journal-replay',
  start: async ({repo, workspaceId}) => {
    if (repo.isReadOnly) return
    for (const entry of await replayPendingEditorJournal(repo, workspaceId)) {
      showUnsavedEditorText(entry.content, 'Text typed just before the app closed could not be saved: its block changed or was deleted since.')
    }
  },
}

export const pendingEditorJournalReplayExtension = appEffectsFacet.of(replayEffect, {source: 'core'})

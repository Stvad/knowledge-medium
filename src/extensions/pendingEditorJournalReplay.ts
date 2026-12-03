/** Writes editor text journaled by a page that closed before storing it
 *  (`@/data/pendingEditorJournal`), once per workspace load, and shows the
 *  user any it does not write. */
import { dropJournaledEditorText, replayPendingEditorJournal } from '@/data/pendingEditorJournal'
import { showUnsavedEditorText } from '@/components/unsavedEditorText'
import { appEffectsFacet, type AppEffect } from './core'

const replayEffect: AppEffect = {
  id: 'core.pending-editor-journal-replay',
  start: async ({repo, workspaceId}) => {
    if (repo.isReadOnly) return
    await replayPendingEditorJournal(repo, workspaceId, entry => showUnsavedEditorText(
      entry.content,
      'Text typed just before the app closed was not saved: its block may have changed since.',
      () => dropJournaledEditorText(entry),
    ))
  },
}

export const pendingEditorJournalReplayExtension = appEffectsFacet.of(replayEffect, {source: 'core'})

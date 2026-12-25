/** Settles editor text journaled by a page that went away before storing it
 *  (`@/data/pendingEditorJournal`), once per workspace load. It writes the text
 *  back only without remote sync: with sync, the local block may not have
 *  received another device's newer text yet, so the text goes to the user. */
import { dropJournaledEditorText, replayPendingEditorJournal } from '@/data/pendingEditorJournal'
import { isRemoteSyncActive } from '@/data/repoProvider'
import { showUnsavedEditorText } from '@/components/unsavedEditorText'
import { appEffectsFacet, type AppEffect } from './core'

export const pendingEditorJournalReplayEffect: AppEffect = {
  id: 'core.pending-editor-journal-replay',
  start: async ({repo, workspaceId}) => {
    if (repo.isReadOnly) return
    await replayPendingEditorJournal(repo, workspaceId, entry => showUnsavedEditorText(
      entry.content,
      'Text typed just before the app closed was not saved.',
      () => dropJournaledEditorText(entry),
    ), {autoWrite: !isRemoteSyncActive()})
  },
}

export const pendingEditorJournalReplayExtension = appEffectsFacet.of(pendingEditorJournalReplayEffect, {source: 'core'})

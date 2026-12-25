/**
 * Binding a gesture to the workspace it was made in.
 *
 * The open workspace can change while a gesture waits on a file picker, a
 * dialog or a capture. A transaction refuses a write to a workspace that is not
 * open, but it cannot tell that the caller READ the open workspace too late: that
 * write looks right and lands in the wrong place. So a gesture takes its
 * workspace before its first await and passes it on.
 */

import { WorkspaceRegistryUnavailableError } from '@/data/api'

/** What to tell the user when a gesture bound to a workspace failed. `fallback`
 *  replaces the error's own message for a cause other than a switch. */
export const gestureFailureMessage = (error: unknown, fallback?: string): string => {
  if (error instanceof WorkspaceRegistryUnavailableError) {
    return 'You switched workspaces before this finished. Go back to the workspace you started in and try again.'
  }
  return fallback ?? (error instanceof Error ? error.message : String(error))
}

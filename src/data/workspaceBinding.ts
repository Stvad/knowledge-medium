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
import type { Block } from '@/data/block'

/** The workspace `block` lives in, or null when its row is deleted or not
 *  loaded. On null, refuse: the open workspace is not a fallback for it. */
export const workspaceOfBlock = (block: Block): string | null => block.peek()?.workspaceId ?? null

export const WORKSPACE_SWITCHED_MESSAGE =
  'You switched workspaces before this finished. Go back to the workspace you started in and try again.'

/** What to tell the user when a gesture bound to a workspace failed. `fallback`
 *  replaces the error's own message for a cause other than a switch. */
export const gestureFailureMessage = (error: unknown, fallback?: string): string => {
  if (error instanceof WorkspaceRegistryUnavailableError) return WORKSPACE_SWITCHED_MESSAGE
  return fallback ?? (error instanceof Error ? error.message : String(error))
}

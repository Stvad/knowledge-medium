/**
 * Find an installed extension block by id or by one of its labels.
 *
 * Direct SQL is the right primitive here: `repo.query.findExtensionBlocks`
 * goes through the cached query layer, which doesn't reliably observe a
 * freshly installed block when the kernel invalidation processors aren't
 * active (e.g. in unit-test repos). enable / disable / uninstall happen
 * immediately after install in the bridge flow, so the lookup needs to
 * see the just-written row without waiting for cache invalidation.
 */

import type {BlockData} from '@/data/api'
import type {Repo} from '@/data/repo'
import {declaresExtensionType, EXTENSION_TYPE} from '@/data/blockTypes'
import type {BlockProperties} from '@/types.js'
import {extensionName} from '@/extensions/extensionToggles.js'

export interface ExtensionHandle {
  /** Extension block id. Either `id` or `label` is required. */
  id?: string
  /** Extension `extension:name` (the label passed at install time). */
  label?: string
}

export interface ExtensionLookupResult {
  block: BlockData
  /** Human-readable label (the block's `extension:name`). */
  label: string | null
}

export const findExtensionBlock = async (
  repo: Repo,
  workspaceId: string,
  handle: ExtensionHandle,
): Promise<ExtensionLookupResult | null> => {
  const idHint = handle.id?.trim()
  const labelHint = handle.label?.trim()
  if (!idHint && !labelHint) {
    throw new Error('findExtensionBlock requires `id` or `label`')
  }

  // Select `content` too: callers such as the agent `enable-extension`
  // compare and approve the stored source (#67), and a content-less BlockData
  // would stand for the empty string instead of the real extension.
  const rows = await repo.db.getAll<{id: string, content: string | null, properties_json: string}>(
    `SELECT b.id, b.content, b.properties_json
       FROM blocks b
       JOIN block_types bt ON bt.block_id = b.id AND bt.workspace_id = b.workspace_id
      WHERE b.workspace_id = ? AND b.deleted = 0 AND bt.type = ?`,
    [workspaceId, EXTENSION_TYPE],
  )
  const candidates: BlockData[] = rows.map(row => {
    const properties = (() => {
      try { return JSON.parse(row.properties_json) as BlockProperties } catch { return {} }
    })()
    return {id: row.id, workspaceId, content: row.content ?? '', properties} as BlockData
  }).filter(declaresExtensionType)
  const matches = candidates.filter(block =>
    idHint ? block.id === idHint : extensionName(block) === labelHint)
  // Any member can name a block anything, so a shared name does not say which
  // one the caller means.
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} extensions are named "${labelHint}": ${matches.map(block => block.id).join(', ')}. Pass the id instead.`,
    )
  }
  const match = matches[0]
  if (!match) return null
  const label = extensionName(match) ?? null
  return {block: match, label}
}

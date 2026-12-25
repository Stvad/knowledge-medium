/**
 * The counterpart, for a replay, of the cleanup that removes a page the app
 * minted for a `[[name]]` once nothing links to it or sits under it
 * (`reapUntouchedAliasSeat`). The cleanup follows an edit in a transaction of
 * its own, so no undo entry holds it: neither the one that puts the page's blocks
 * back, nor an older one that edited the page.
 */
import type { BlockData } from '@/data/api'
import { aliasSeatNamespacesInTx } from '@/data/aliasSeatNamespace'
import type { Repo } from '@/data/repo'
import { generatedSeatFieldIds, isAliasSeatSlotId, matchesAliasSeatSeed } from '@/data/targets'
import type { TxImpl } from './txEngine'

const newestFirst = (rows: readonly BlockData[]): BlockData[] =>
  [...rows].sort((a, b) => b.updatedAt - a.updatedAt)

/** The rows that bring back the tombstoned page at `id`, parents first: the page
 *  and the property rows the cleanup took with it. None unless the page is as
 *  the app minted it; one somebody made something of was deleted by somebody. */
export const reapedSeatRows = async (tx: TxImpl, repo: Repo, id: string): Promise<BlockData[]> => {
  const page = await tx.get(id)
  if (page === null || !page.deleted || !matchesAliasSeatSeed(page)) return []
  const {workspaceId} = page
  const seats = await aliasSeatNamespacesInTx(tx, repo, workspaceId)
  if (!isAliasSeatSlotId(seats, id, page.content, workspaceId)) return []

  // Elsewhere the cleanup removes only a page with nothing under it.
  if (!await tx.isPropertyChildBackedWorkspace(workspaceId)) return [page]
  const rows = [page]
  // Newest, because a tombstone from before the cleanup is a value the page no
  // longer had.
  const fieldRows = newestFirst(await tx.tombstonedPropertyFieldRows(workspaceId, id))
  for (const fieldId of generatedSeatFieldIds(workspaceId)) {
    const fieldRow = fieldRows.find(row => row.referenceTargetId === fieldId)
    if (fieldRow === undefined) continue
    rows.push(fieldRow, ...newestFirst(await tx.deletedChildrenOf(fieldRow.id)).slice(0, 1))
  }
  return rows
}

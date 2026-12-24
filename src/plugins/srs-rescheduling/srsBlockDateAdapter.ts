/**
 * BlockDateAdapter that targets `srsNextReviewDateProp` on SRS blocks.
 * Exposes SRS scheduling in absolute-ISO form so the calendar sheet and
 * scrub gestures can drive SRS rescheduling through the same adapter
 * contract as inline date references.
 */
import type { Block } from '@/data/block'
import { ChangeScope } from '@/data/api'
import { getBlockTypes } from '@/data/properties.js'
import { safeDecodeRowProperty } from '@/data/rowProperty'
import { dailyNoteIsoFromRow, getOrCreateDailyNote, isValidDateAlias } from '@/plugins/daily-notes/dailyNotes'
import type { BlockDateAdapter } from '@/plugins/daily-notes/blockDateAdapter.js'
import { SRS_SM25_TYPE, srsNextReviewDateProp } from './schema.ts'

const decodeNextReviewDateId = (properties: Record<string, unknown>): string | null =>
  safeDecodeRowProperty({properties}, srsNextReviewDateProp) || null

const dailyNoteIsoFromBlockId = async (
  block: Block,
  dailyNoteId: string,
): Promise<string | null> => {
  const data = await block.repo.load(dailyNoteId)
  if (!data) return null
  // The shared read: a day that yielded its ISO name to another page is titled by its long
  // form, so an alias or title scan finds no date and the card reads as unscheduled.
  const iso = dailyNoteIsoFromRow(data)
  if (iso) return iso
  const content = data.content.trim()
  return isValidDateAlias(content) ? content : null
}

export const srsBlockDateAdapter: BlockDateAdapter = {
  id: 'srs-rescheduling.next-review-date',
  dueProperty: srsNextReviewDateProp.name,
  canHandle: (block: Block) => {
    const data = block.peek()
    if (!data) return false
    if (!getBlockTypes(data).includes(SRS_SM25_TYPE)) return false
    return decodeNextReviewDateId(data.properties) !== null
  },
  getCurrentIso: async (block: Block) => {
    const data = block.peek() ?? await block.load()
    if (!data || !getBlockTypes(data).includes(SRS_SM25_TYPE)) return null
    const dailyId = decodeNextReviewDateId(data.properties)
    if (!dailyId) return null
    return dailyNoteIsoFromBlockId(block, dailyId)
  },
  setIso: async (block: Block, iso: string) => {
    if (block.repo.isReadOnly) return false
    const data = block.peek() ?? await block.load()
    if (!data || !getBlockTypes(data).includes(SRS_SM25_TYPE)) return false

    // One undo entry for the whole action, daily-note creation included.
    return block.repo.undoGroup(async repo => {
      const targetDaily = await getOrCreateDailyNote(repo, data.workspaceId, iso)

      let written = false
      await repo.tx(async tx => {
        const row = await tx.get(block.id)
        if (!row || !getBlockTypes(row).includes(SRS_SM25_TYPE)) return
        await tx.setProperty(block.id, srsNextReviewDateProp, targetDaily.id)
        written = true
      }, {scope: ChangeScope.BlockDefault, description: 'set srs next review date'})

      return written
    })
  },
}

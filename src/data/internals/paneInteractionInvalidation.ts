/**
 * The row dep for readers of a panel row that never read where the user is
 * in that pane.
 *
 * Focus, edit mode, selection and scroll live on the panel row itself, so a
 * plain row dep wakes every reader of the row on each keystroke or scroll
 * tick. The layout readers (`layoutSessionRows`) only read the arrangement:
 * which block a pane shows, its mode, flags, size and the panel tree.
 */

import type { ChangeSnapshot, InvalidationRule } from '@/data/invalidation.js'
import {
  editorFocusRequestProp,
  editorSelection,
  focusedBlockLocationProp,
  isEditingProp,
  scrollTopProp,
} from '@/data/properties'

/** Keyed by block id. Fired for every changed row unless
 *  {@link isPaneInteractionOnlyChange}. */
export const KERNEL_ROW_BEYOND_PANE_INTERACTION_CHANNEL = 'kernel.rowBeyondPaneInteraction'

/** Where the user is in a pane. A reader that reads any of these off a row
 *  needs a plain row dep. */
export const PANE_INTERACTION_PROPERTY_NAMES: ReadonlySet<string> = new Set([
  focusedBlockLocationProp.name,
  isEditingProp.name,
  editorSelection.name,
  editorFocusRequestProp.name,
  scrollTopProp.name,
])

/** Bumped by every write, so no reader of the arrangement reads them. */
const WRITE_STAMP_COLUMNS: ReadonlySet<string> = new Set(['updatedAt', 'userUpdatedAt'])

const sameEncoded = (a: unknown, b: unknown): boolean =>
  a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b))

const keysOf = (a: object, b: object): Set<string> => new Set([...Object.keys(a), ...Object.keys(b)])

/** True only when the row exists on both sides, a pane-interaction property
 *  moved, and every other difference is a write stamp or another of those
 *  properties. Any other column, including one added later, counts as a
 *  change. */
export const isPaneInteractionOnlyChange = ({before, after}: ChangeSnapshot): boolean => {
  if (!before || !after) return false
  const beforeProps = before.properties ?? {}
  const afterProps = after.properties ?? {}
  // First, and cheap: every changed row of every commit and sync batch comes
  // through here, and almost none carry these properties.
  if ([...PANE_INTERACTION_PROPERTY_NAMES].every(name => sameEncoded(beforeProps[name], afterProps[name]))) return false
  for (const key of keysOf(before, after)) {
    if (key === 'properties' || WRITE_STAMP_COLUMNS.has(key)) continue
    if (!sameEncoded(before[key as keyof typeof before], after[key as keyof typeof after])) return false
  }
  for (const name of keysOf(beforeProps, afterProps)) {
    if (PANE_INTERACTION_PROPERTY_NAMES.has(name)) continue
    if (!sameEncoded(beforeProps[name], afterProps[name])) return false
  }
  return true
}

export const paneInteractionInvalidationRule: InvalidationRule = {
  id: 'core.rowBeyondPaneInteraction',
  collectFromSnapshots: (snapshots, emit) => {
    for (const [id, snapshot] of snapshots) {
      if (!isPaneInteractionOnlyChange(snapshot)) emit(KERNEL_ROW_BEYOND_PANE_INTERACTION_CHANNEL, id)
    }
  },
}

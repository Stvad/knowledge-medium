import { PROPERTY_SCHEMA_TYPE } from '@/data/blockTypes'
import { jsonValuesEqual } from '@/data/internals/jsonCanonical'
import { presetConfigProp, presetIdProp, propertyNameProp, typesProp } from '@/data/properties'
import {
  typedBlocksReferenceKey,
  type ChangeSnapshotSide,
  type InvalidationRule,
} from '@/data/invalidation'

export const BACKLINK_PRESENTATION_CHANNEL = 'backlinks.presentation'
/** Keys on the presentation channel. A target key: a value of the target
 *  changed its canonical spelling or placement. A field key: the row may have
 *  changed whether its children read as a field's values; the any-field key
 *  fires with every field key. The workspace key: a definition changed. */
export const backlinkPresentationTargetKey = typedBlocksReferenceKey
export const backlinkPresentationAnyFieldKey = (workspaceId: string): string => `${workspaceId}\u0000field`
export const backlinkPresentationFieldKey = (workspaceId: string, fieldId: string): string =>
  `${backlinkPresentationAnyFieldKey(workspaceId)}\u0000${fieldId}`

type Side = ChangeSnapshotSide | null
const isDefinition = (side: Side): boolean => {
  const types = side?.properties?.[typesProp.name]
  return Array.isArray(types) && types.includes(PROPERTY_SCHEMA_TYPE)
}

/** Membership can change without reference edges changing: an equal list
 *  member moves out, a field is unmarked, or its definition changes. */
export const backlinkPresentationInvalidation: InvalidationRule = {
  id: 'backlinks.presentation-invalidation',
  collectFromSnapshots: (snapshots, emit) => {
    for (const [id, {before, after}] of snapshots) {
      const placementChanged = before?.parentId !== after?.parentId
        || before?.workspaceId !== after?.workspaceId
        || before?.deleted !== after?.deleted
        || before?.isFieldForm !== after?.isFieldForm
      // A field row only changes which of ITS values are hidden: the handles
      // that read a value under it depend on its field key.
      const fieldChanged = (before?.isFieldForm || after?.isFieldForm)
        && (placementChanged || before?.referenceTargetId !== after?.referenceTargetId)
      const definitionChanged = (isDefinition(before) || isDefinition(after))
        && (isDefinition(before) !== isDefinition(after) || placementChanged
          || before?.properties?.[propertyNameProp.name] !== after?.properties?.[propertyNameProp.name]
          || before?.properties?.[presetIdProp.name] !== after?.properties?.[presetIdProp.name]
          || !jsonValuesEqual(before?.properties?.[presetConfigProp.name], after?.properties?.[presetConfigProp.name]))
      for (const side of [before, after]) {
        if (!side) continue
        if (fieldChanged) {
          emit(BACKLINK_PRESENTATION_CHANNEL, backlinkPresentationFieldKey(side.workspaceId, id))
          emit(BACKLINK_PRESENTATION_CHANNEL, backlinkPresentationAnyFieldKey(side.workspaceId))
        }
        if (definitionChanged) emit(BACKLINK_PRESENTATION_CHANNEL, side.workspaceId)
      }
      // A wikilink reads as a value once its edge carries the text's alias,
      // which the reference parse stores in a later commit than the content.
      if (!placementChanged && before?.content === after?.content
        && before?.referenceTargetId === after?.referenceTargetId
        && jsonValuesEqual(before?.references, after?.references)) continue
      for (const side of [before, after]) {
        if (!side) continue
        for (const ref of side.references ?? []) {
          const named = side.referenceTargetId === ref.id && side.content?.startsWith('[[')
          if (!ref.sourceField && (side.content === `((${ref.id}))` || named)) {
            emit(BACKLINK_PRESENTATION_CHANNEL, backlinkPresentationTargetKey(side.workspaceId, ref.id))
          }
        }
      }
    }
  },
}

import {isPropertyChangeScope, type BlockData, type PropertyChangeScope, type PropertySchemaOrigin} from '@/data/api'
import {PROPERTY_SCHEMA_TYPE} from '@/data/blockTypes'
import {seededDefinitionKey, seedKeyOwner} from '@/data/definitionSeeds'
import {isPropertySeedKey} from '@/data/propertySeeds'
import {decodeRowProperty, peekRowProperty} from '@/data/rowProperty'
import {
  hasBlockType,
  propertyChangeScopeProp,
  propertyHiddenProp,
  propertyHideInOutlineProp,
  propertyNameProp,
} from '@/data/properties'

/** Codec-less facts carried by every usable property-definition row.
 * Behavior (preset/codec/default construction) deliberately lives elsewhere. */
export interface PropertyDefinitionMetadata {
  readonly fieldId: string
  readonly workspaceId: string
  readonly createdAt: number
  readonly name: string
  readonly changeScope: PropertyChangeScope
  readonly hidden: boolean
  /** See `propertyHideInOutlineProp`. Present only when the row stores it;
   *  read it through `effectiveHideInOutline`. */
  readonly hideInOutline?: boolean
  readonly origin: PropertySchemaOrigin
  /** Present only when seed provenance passes the deterministic-id check. */
  readonly seedKey?: string
}

export const propertySchemaOriginForSeedKey = (seedKey: string): PropertySchemaOrigin => {
  const owner = seedKeyOwner(seedKey)
  return owner === 'system:kernel-data' ? 'kernel' : `plugin:${owner}`
}

/** Parse block-readable definition facts without consulting the preset
 * registry. Non-definition/deleted/nameless rows and rows with malformed
 * metadata fields return null; a malformed, wrong-id, or non-`/property/`
 * seed marker is the one deliberate exception and demotes to ordinary user
 * provenance. */
export const parsePropertyDefinitionMetadata = (
  row: Pick<BlockData, 'id' | 'workspaceId' | 'properties' | 'deleted' | 'createdAt'>,
): PropertyDefinitionMetadata | null => {
  if (row.deleted) return null

  try {
    if (!hasBlockType(row, PROPERTY_SCHEMA_TYPE)) return null
    const name = decodeRowProperty(row, propertyNameProp)
    if (name.length === 0) return null
    const changeScope = decodeRowProperty(row, propertyChangeScopeProp)
    // Enum decode is deliberately membership-lenient for historical stored
    // strings; definition metadata still requires one of the real tx scopes.
    if (!isPropertyChangeScope(changeScope)) return null
    const hidden = decodeRowProperty(row, propertyHiddenProp)
    // Kept only when STORED, false included: unset falls back to the seed's
    // declaration (`effectiveHideInOutline`), a stored value does not.
    const storedHideInOutline = peekRowProperty(row, propertyHideInOutlineProp)
    const hideInOutline = storedHideInOutline === undefined ? {} : {hideInOutline: storedHideInOutline}

    // Require PROPERTY provenance. `seededDefinitionKey` now also validates
    // `/type/` rows (a `block-type` block can be a valid seeded definition), so a
    // dual-typed or imported row carrying a `/type/` `seed:key` at the shared
    // deterministic id must NOT read as a seeded property — `propertySchemaOriginForSeedKey`
    // assumes a `/property/` segment and would truncate a `/type/` owner. Demote
    // anything without a valid `/property/` key to ordinary user provenance.
    const seedKey = seededDefinitionKey(row)
    if (seedKey === undefined || !isPropertySeedKey(seedKey)) {
      return {
        fieldId: row.id,
        workspaceId: row.workspaceId,
        createdAt: row.createdAt,
        name,
        changeScope,
        hidden,
        ...hideInOutline,
        origin: 'user',
      }
    }

    // The validated key proved this `/property/` seed's deterministic id matches
    // the row for its own workspace.
    return {
      fieldId: row.id,
      workspaceId: row.workspaceId,
      createdAt: row.createdAt,
      name,
      changeScope,
      hidden,
      ...hideInOutline,
      origin: propertySchemaOriginForSeedKey(seedKey),
      seedKey,
    }
  } catch {
    return null
  }
}

/**
 * Alias plugin's toast for its own `alias.collision` ProcessorRejection.
 *
 * The alias.sync same-tx processor throws `ProcessorRejection {code:
 * 'alias.collision', meta}` when a block tries to claim an alias already
 * held by a different live block. This module owns everything the *user*
 * sees for that rejection — the meta shape, the copy, and the actionable
 * `AliasCollisionToast` — and contributes it through the generic
 * `rejectionToastFacet`. Core (`extensions/processorRejectionToast`) stays
 * ignorant of `alias.collision`: it just renders whatever the registered
 * contribution returns, inside its own `showCustom` envelope.
 */
import { createElement } from 'react'
import { truncate } from '@/utils/string'
import type { ProcessorRejection } from '@/data/api'
import type { AliasCollisionOrigin } from '@/data/aliasClaim'
import type { Repo } from '@/data/repo'
import type { RejectionToastContribution } from '@/extensions/core.js'
import { AliasCollisionToast } from './AliasCollisionToast.tsx'

interface AliasCollisionMeta {
  alias: string
  /** Null when no live block holds the name once the write is rolled back:
   *  both claimants were in it. */
  conflictingBlockId: string | null
  conflictingBlockTitle: string
  workspaceId: string
  attemptedOn: string
  dropSourceAliases?: string[]
  collisionOrigin?: AliasCollisionOrigin
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string')

const isAliasCollisionMeta = (meta: unknown): meta is AliasCollisionMeta =>
  meta !== null
  && typeof meta === 'object'
  && typeof (meta as AliasCollisionMeta).alias === 'string'
  && ((meta as AliasCollisionMeta).conflictingBlockId === null
    || typeof (meta as AliasCollisionMeta).conflictingBlockId === 'string')
  && typeof (meta as AliasCollisionMeta).conflictingBlockTitle === 'string'
  && typeof (meta as AliasCollisionMeta).workspaceId === 'string'
  && typeof (meta as AliasCollisionMeta).attemptedOn === 'string'
  && (
    (meta as AliasCollisionMeta).dropSourceAliases === undefined
    || isStringArray((meta as AliasCollisionMeta).dropSourceAliases)
  )
  && (
    (meta as AliasCollisionMeta).collisionOrigin === undefined
    || typeof (meta as AliasCollisionMeta).collisionOrigin === 'string'
  )

/** `rejectionToastFacet` contribution for `alias.collision`. */
export const aliasCollisionRejectionToast: RejectionToastContribution = {
  code: 'alias.collision',
  render: (error: ProcessorRejection, repo: Repo, toastId: string | number) => {
    if (!isAliasCollisionMeta(error.meta)) {
      return createElement('span', null, error.message)
    }
    const {
      alias,
      attemptedOn,
      conflictingBlockId,
      conflictingBlockTitle,
      workspaceId,
      dropSourceAliases,
      collisionOrigin,
    } = error.meta
    // Blank-title fallback: a block can legitimately claim an alias with
    // empty content, in which case the title would be useless in the
    // toast — fall back to showing the alias text.
    const displayTitle = conflictingBlockTitle.trim() === ''
      ? `"${alias}"`
      : `"${truncate(conflictingBlockTitle, 60)}"`
    const isReplay = collisionOrigin === 'undo' || collisionOrigin === 'redo'
    // No merge without a live block to merge from: one the rolled-back tx
    // created no longer exists, and one a refused undo or redo would restore is
    // usually still deleted, so merging from it does nothing.
    const offerMerge = conflictingBlockId !== null && collisionOrigin !== 'create' && !isReplay
    const messageOf = (): string => {
      if (isReplay) {
        if (conflictingBlockId === null) {
          return `Can't ${collisionOrigin}: it would leave two pages with the name "${alias}". Nothing was changed.`
        }
        // No "rename that page and try again": the rename would be the newest
        // undo step, so the next undo takes it back.
        const holder = displayTitle === `"${alias}"` ? 'another page' : `the page ${displayTitle}`
        return `Can't ${collisionOrigin}: it would bring back the name "${alias}", but ${holder} uses it now. Nothing was changed.`
      }
      if (conflictingBlockId === null) return error.message
      return offerMerge
        ? `Alias "${alias}" is already used by ${displayTitle}. Your edit was reverted — try a different name or merge with the existing page.`
        : `Alias "${alias}" is already used by ${displayTitle}. Nothing was created — try a different name.`
    }
    return createElement(AliasCollisionToast, {
      toastId,
      message: messageOf(),
      alias,
      attemptedOn,
      conflictingBlockId,
      conflictingBlockTitle,
      workspaceId,
      dropSourceAliases,
      offerMerge,
      repo,
    })
  },
}

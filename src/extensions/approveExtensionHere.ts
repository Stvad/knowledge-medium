import {ChangeScope} from '@/data/api'
import type {ExtensionApprovalStatus} from './dynamicExtensions.js'
import {refreshAppRuntime} from '@/facets/runtimeEvents.js'
import {
  approveExtension,
  hashExtensionSource,
  lookupApproval,
} from '@/extensions/compileExtensionModule.js'
import type {Repo} from '@/data/repo'
import {showError} from '@/utils/toast.js'
import {confirmExtensionApproval} from './confirmExtensionApproval.js'
import {extensionsUnderReview} from './extensionsUnderReview.js'

type Revision = Pick<ExtensionApprovalStatus, 'name' | 'kind' | 'liveSource' | 'liveHash'>

/** One approval per extension at a time: a second click while one runs (a double click
 *  lands before the dialog opens) does nothing. */
export const approveExtensionHere = async (repo: Repo, blockId: string, revision: Revision): Promise<boolean> => {
  if (extensionsUnderReview.has(blockId)) return false
  extensionsUnderReview.add(blockId)
  try {
    return await reviewAndApprove(repo, blockId, revision)
  } finally {
    extensionsUnderReview.delete(blockId)
  }
}

const reviewAndApprove = async (
  repo: Repo,
  blockId: string,
  {name, kind, liveSource, liveHash}: Revision,
): Promise<boolean> => {
  try {
    // A read failure may hide an existing pin.
    const approval = await lookupApproval(blockId)
    if (approval.status === 'unreadable') {
      showError(
        `Couldn't enable "${name}" — couldn't read its approval state. Try again.`,
      )
      return false
    }
    const block = await repo.load(blockId)
    if (!block || block.deleted) {
      showError(`Couldn't enable "${name}" — its definition block wasn't found.`)
      return false
    }
    const changed = () => {
      refreshAppRuntime()
      showError(`“${name}” changed. Review the new version before approving it.`)
      return false
    }
    if (block.content !== liveSource || await hashExtensionSource(liveSource) !== liveHash) return changed()
    const approvedSource = approval.status === 'approved' ? approval.record.approvedSource : undefined
    if (!await confirmExtensionApproval({name, source: liveSource, approvedSource})) return false
    if (kind === 'imports-unpinned') {
      const {pinExtensionImports} = await import('@knowledge-medium/agent-cli/freezeExtensionImports')
      const pinned = await pinExtensionImports(liveSource)
      const written = await repo.tx(async tx => {
        const current = await tx.get(blockId)
        if (current?.content !== liveSource || current.deleted) return false
        await tx.update(blockId, {content: pinned.source})
        return true
      }, {scope: ChangeScope.BlockDefault, description: 'Pin extension imports'})
      if (!written) return changed()
      try {
        await approveExtension(blockId, pinned.source, undefined, pinned.vendored)
      } catch (error) {
        refreshAppRuntime()
        throw new Error(`Imports were pinned, but the device approval failed: ${error instanceof Error ? error.message : error}`, {cause: error})
      }
    } else {
      await approveExtension(blockId, liveSource)
    }
    return true
  } catch (error) {
    console.error(`Failed to approve extension ${blockId}`, error)
    showError(
      `Couldn't enable "${name}" — ${
        error instanceof Error ? error.message : 'approval could not be saved'
      }.`,
    )
    return false
  }
}

import { defineSameTxProcessor, type BlockData, type SameTxCtx, type SameTxEvent } from '@/data/api'
import { USER_TYPE } from '@/data/blockTypes'
import { hasBlockType } from '@/data/properties'
import { userPageBlockId } from '@/data/stateBlocks'
import { isAgentTx } from './agentWrites.ts'

const isUserPage = (row: BlockData | null | undefined): boolean =>
  row != null && hasBlockType(row, USER_TYPE)

/** The id of the first block on the chain from `id` up to its root (`id`
 *  included) that is another member's user page, or null. Memoized per pass:
 *  rows created under one parent share its walk. */
const foreignUserPageFinder = (event: SameTxEvent, ctx: SameTxCtx) => {
  const ownPage = userPageBlockId(event.workspaceId, event.user.id)
  const found = new Map<string, Promise<string | null>>()
  const find = (id: string): Promise<string | null> => {
    let result = found.get(id)
    if (!result) {
      result = ctx.tx.get(id).then(row => {
        if (id !== ownPage && (isUserPage(row) || isUserPage(ctx.txBaselineOf(id)))) return id
        return row?.parentId ? find(row.parentId) : null
      })
      found.set(id, result)
    }
    return result
  }
  return find
}

/** An agent transaction may not write inside another member's user page — the
 *  page itself, their Preferences and ui-state subtrees, and anything else
 *  filed under it. Checked over every row the tx wrote, at BOTH ends of a
 *  move, so taking a block out of such a page is refused like putting one in.
 *
 *  Every block on the chain is asked, not just the root: a user page is
 *  created parentless, but nothing keeps a person from nesting one. A block
 *  counts as a user page if it is typed `user` before OR after the tx, so
 *  stripping the type in the same write does not unlock it. Ancestry is read
 *  in the tx's own state: an ancestor this tx moved is itself a written row,
 *  checked from its old parent.
 *
 *  Not covered: `eval`, `sql execute` and `run-action` (arbitrary code, not
 *  agent-described), post-commit follow-ups, and a same-tx processor
 *  registered after this one. */
export const foreignUserPageGuard = defineSameTxProcessor({
  name: 'agent-runtime.refuseForeignUserPageWrites',
  watches: {
    kind: 'field',
    table: 'blocks',
    fields: ['content', 'properties', 'parentId', 'orderKey', 'deleted'],
  },
  apply: async (event, ctx) => {
    if (!isAgentTx(ctx.tx.meta)) return
    const foreignUserPageAbove = foreignUserPageFinder(event, ctx)
    for (const {before, after} of event.changedRows) {
      const id = (after ?? before!).id
      const movedFrom = before?.parentId && before.parentId !== after?.parentId ? before.parentId : null
      const page = await foreignUserPageAbove(id) ?? (movedFrom && await foreignUserPageAbove(movedFrom))
      if (page) {
        throw new Error(
          `${ctx.tx.meta.description}: block ${id} is inside another member's user page ${page}. `
          + "Agent writes may not change another member's page, preferences or UI state — nothing was written.",
        )
      }
    }
  },
})

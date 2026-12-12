import { defineSameTxProcessor, type BlockData, type SameTxCtx, type SameTxEvent } from '@/data/api'
import { USER_TYPE } from '@/data/blockTypes'
import { hasBlockType } from '@/data/properties'
import { userPageBlockId } from '@/data/stateBlocks'
import { isAgentTx } from './agentWrites.ts'

/** Lowest of the same-tx processors, which run in ascending precedence. */
export const FOREIGN_USER_PAGE_GUARD_PRECEDENCE = -1000

const isUserPage = (row: BlockData | null | undefined): boolean =>
  row != null && hasBlockType(row, USER_TYPE)

/** The id of the first block on the chain from a row up to its root (the row
 *  included) that is another member's user page, or null. A block is one if it
 *  is typed `user` now or at tx start — `changedRows.before`, not
 *  `txBaselineOf`, whose settled-write overlay already shows a projected type
 *  removal. A parent cycle (sync can form one) ends the walk. Answers are
 *  memoized for every block on a walked path: rows created under one parent
 *  share it. */
const foreignUserPageFinder = (event: SameTxEvent, ctx: SameTxCtx) => {
  const ownPage = userPageBlockId(event.workspaceId, event.user.id)
  const txStart = new Map(event.changedRows.map(({before, after}) => [(after ?? before!).id, before]))
  const known = new Map<string, string | null>()
  return async (start: string): Promise<string | null> => {
    const path = new Set<string>()
    let found: string | null = null
    for (let id: string | null = start; id !== null && !path.has(id);) {
      if (known.has(id)) {
        found = known.get(id)!
        break
      }
      path.add(id)
      const row = await ctx.tx.get(id)
      if (id !== ownPage && (isUserPage(row) || isUserPage(txStart.get(id)))) {
        found = id
        break
      }
      id = row?.parentId ?? null
    }
    for (const id of path) known.set(id, found)
    return found
  }
}

/** An agent transaction may not write inside another member's user page — the
 *  page itself, their Preferences and ui-state subtrees, and anything else
 *  filed under it. Checked over every row the agent call wrote, at BOTH ends of a
 *  move, so taking a block out of such a page is refused like putting one in.
 *
 *  Every block on the chain is asked, not just the root: a user page is
 *  created parentless, but nothing keeps a person from nesting one. A block
 *  counts as a user page if it is typed `user` before OR after the tx, so
 *  stripping the type in the same write does not unlock it. Ancestry is read
 *  in the tx's own state: an ancestor this tx moved is itself a written row,
 *  checked from its old parent.
 *
 *  Runs before every other same-tx processor (`FOREIGN_USER_PAGE_GUARD_PRECEDENCE`),
 *  so it judges the agent call's own writes. The app's upkeep of other rows —
 *  a rename rewriting links, a delete inlining references to it — reaches
 *  another member's page as it would for a person, and is not refused.
 *  Accepted, not checked last against an allowlist of processors: that upkeep
 *  can carry text the agent wrote elsewhere (edit a block their page
 *  references, then delete it), exactly as a person's edits can.
 *
 *  Not covered: `eval`, `sql execute` and `run-action` (arbitrary code, not
 *  agent-described), and post-commit follow-ups. */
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

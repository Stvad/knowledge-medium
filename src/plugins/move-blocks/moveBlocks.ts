/**
 * Core "move these blocks there" operation, shared by the move command
 * and drag-and-drop: every block moves inside ONE transaction, so the
 * batch lands whole or not at all, and a single cmd-Z reverts it. The
 * batch ordering rule lives with the in-tx primitive, `moveBlocksInTx`
 * (`@/data/mutators.js`), which a paste completing a cut also uses.
 */
import type { Repo } from '@/data/repo.js'
import { ChangeScope } from '@/data/api'
import { moveBlocksInTx, revealChildren, type MoveTarget } from '@/data/mutators.js'
import { pluralize } from '@/utils/pluralize.js'

export interface MoveBlocksResult {
  /** The roots that moved (descendants pruned), in the order they were
   *  placed. Never empty for a non-empty input. */
  movedIds: readonly string[]
}

/**
 * Moves `blockIds` to `target`, preserving input order. A block inside another
 * of them goes along with it ({@link moveBlocksInTx}).
 *
 * Moving a block into itself or into its own descendant is refused —
 * not by a check here, but because `core.move` → `tx.move` throws
 * `CycleError`. Callers are expected to never offer such a destination;
 * this is only the backstop. Any error (`CycleError`,
 * `ParentDeletedError`, …) rolls the whole batch back and propagates.
 *
 * A collapsed destination is expanded in the same transaction.
 * `core.move` deliberately doesn't reveal — it's the programmatic
 * placement primitive materialization, merge and the agent bridge use,
 * and those must not disturb a user's fold state — but a USER-initiated
 * move into a collapsed block would otherwise make the rows vanish from
 * the source and stay hidden at the target, which reads as data loss.
 */
export const moveBlocksTo = async (
  repo: Repo,
  blockIds: readonly string[],
  target: MoveTarget,
): Promise<MoveBlocksResult> => {
  if (blockIds.length === 0) return { movedIds: [] }

  return repo.tx(async tx => {
    const movedIds = await moveBlocksInTx(tx, blockIds, target)
    if (target.parentId !== null) await revealChildren(tx, target.parentId)
    return { movedIds }
  }, {
    scope: ChangeScope.BlockDefault,
    description: `move ${pluralize(blockIds.length, 'block')}`,
  })
}

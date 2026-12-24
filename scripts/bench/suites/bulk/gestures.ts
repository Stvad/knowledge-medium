/** One user gesture over many blocks. Each runs at two sizes, so a count that
 *  grows faster than the selection shows. */

import {randomUUID} from 'node:crypto'
import {ChangeScope} from '@/data/api'
import type {Block} from '@/data/block.js'
import {typesProp} from '@/data/properties.js'
import {decodeRowProperty} from '@/data/rowProperty.js'
import {pasteMultilineText} from '@/paste/operations.js'
import {appendTagToBlocks} from '@/plugins/block-tagging/appendTag.js'
import {WORD_COUNTER_TYPE} from '@/plugins/character-counter/blockType.js'
import {addWordCounterAction} from '@/plugins/character-counter/actions.js'
import {FIND_REPLACE_APPLY_CONTENT_REPLACE_MUTATOR, FIND_REPLACE_SEARCH_CONTENT_QUERY} from '@/plugins/find-replace/dataExtension.js'
import type {ApplyContentReplaceResult, ContentSearchResult} from '@/plugins/find-replace/types.js'
import {importRoam} from '@/plugins/roam-import/import.js'
import type {RoamExport} from '@/plugins/roam-import/types.js'
import {bindBlockActionContext, createSharedBlockActions} from '@/shortcuts/blockActions.js'
import {ActionContextTypes, type MultiSelectModeDependencies} from '@/shortcuts/types.js'
import {applyToAllBlocksInSelection} from '@/shortcuts/utils.js'
import {serializeBlock, serializeSelectedBlocks} from '@/utils/copy.js'
import {deleteBlocksThroughUi} from '@/utils/deleteBlockThroughUi.js'
import {getDialogQueue} from '@/utils/dialogs.js'
import {expectCount, liveCount, outlineText, scratchRoot, scratchSiblings, type Bulk} from './context.js'

const LINK = 'Hub small'

const pasteCases = async (bulk: Bulk): Promise<void> => {
  const {repo, run} = bulk
  for (const lines of [250, 1000]) {
    await run({
      id: `bulk/paste-${lines}`,
      what: `Paste a ${lines}-line outline under a block; every fifth line links a page`,
      reps: 2,
      prepare: async rep => ({target: repo.block(await scratchRoot(bulk)), text: outlineText(lines, LINK, `Pasted ${rep}`)}),
      run: async ({target, text}) => {
        expectCount('pasted roots', (await pasteMultilineText(text, target, repo)).length, lines / 10)
      },
    })
  }
}

const roamExport = (blocks: number, rep: number): RoamExport => {
  const perPage = 25
  const pages = blocks / perPage
  const title = (page: number) => `Import ${rep} page ${page % pages}`
  return Array.from({length: pages}, (_, page) => ({
    title: title(page),
    uid: `p-${rep}-${blocks}-${page}`,
    children: Array.from({length: perPage / 5}, (_, section) => ({
      uid: `s-${rep}-${blocks}-${page}-${section}`,
      string: `Section ${section} of [[${title(page + section + 1)}]]`,
      children: Array.from({length: 4}, (_, leaf) => ({
        uid: `l-${rep}-${blocks}-${page}-${section}-${leaf}`,
        string: leaf === 0 ? '{{[[TODO]]}} follow up' : leaf === 1 ? `((s-${rep}-${blocks}-${page}-${section}))` : `Imported note ${leaf}`,
      })),
    })),
  }))
}

const importCases = async ({repo, manifest, run}: Bulk): Promise<void> => {
  for (const blocks of [250, 1000]) {
    await run({
      id: `bulk/roam-import-${blocks}`,
      what: `Import a Roam export of ${blocks} new blocks on ${blocks / 25} linked pages`,
      reps: 1,
      prepare: rep => roamExport(blocks, rep),
      run: async pages => {
        const summary = await importRoam(pages, repo, {workspaceId: manifest.workspaceId, currentUserId: repo.user.id})
        expectCount('imported blocks', summary.blocksWritten, blocks)
      },
    })
  }
}

const copyCases = async (bulk: Bulk): Promise<void> => {
  const {repo, manifest, run} = bulk
  await run({
    id: 'bulk/copy-long-page',
    what: 'Serialize the 1,500-block page for the clipboard',
    reps: 5,
    run: async () => {
      expectCount('copied blocks', (await serializeBlock(repo.block(manifest.longPage))).blocks.length, 1501)
    },
  })
  for (const count of [25, 100]) {
    await run({
      id: `bulk/copy-selection-${count}`,
      what: `Serialize ${count} selected sibling blocks for the clipboard`,
      reps: 5,
      prepare: async () => (await scratchSiblings(bulk, count, n => `Row ${n}`)).blocks.map(block => block.id),
      run: async ids => {
        expectCount('copied blocks', (await serializeSelectedBlocks(ids, repo)).blocks.length, count)
      },
    })
  }
}

/** A page of `rows` blocks shaped like {@link outlineText}, and a block on
 *  another page quoting one of them. */
const doomedPage = async (bulk: Bulk, rows: number) => {
  const {repo, manifest: {workspaceId}} = bulk
  const root = await scratchRoot(bulk)
  const ids: string[] = []
  await repo.tx(async tx => {
    let [top, middle] = [root, root]
    await tx.createMany(Array.from({length: rows}, (_, n) => {
      const level = n % 10 === 0 ? 0 : n % 5 === 0 ? 1 : 2
      const id = randomUUID()
      const parentId = [root, top, middle][level]
      if (level === 0) top = middle = id
      if (level === 1) middle = id
      ids.push(id)
      return {id, workspaceId, parentId, orderKey: `a${String(n).padStart(5, '0')}`, content: `Doomed ${n}`}
    }))
  }, {scope: ChangeScope.BlockDefault})
  return {root, ids: [root, ...ids]}
}

const deleteCases = async (bulk: Bulk): Promise<void> => {
  const {db, repo, run, wanted} = bulk
  for (const rows of [375, 1500]) {
    const cases = {
      delete: `bulk/delete-page-${rows}`, quoted: `bulk/delete-quoted-page-${rows}`, undo: `bulk/undo-delete-${rows}`,
    }
    if (!Object.values(cases).some(wanted)) continue
    const {root, ids} = await doomedPage(bulk, rows)
    const live = () => liveCount(db, ids)
    const remove = async () => {
      await repo.block(root).delete()
      expectCount('rows left', await live(), 0)
    }
    const restore = async () => {
      if (await live() === 0) await repo.undo()
      expectCount('rows restored', await live(), ids.length)
    }
    await run({
      id: cases.delete,
      what: `Delete a page of ${rows} blocks`,
      reps: 2,
      prepare: restore,
      run: remove,
    })
    await run({
      id: cases.undo,
      what: `Undo the deletion of a page of ${rows} blocks`,
      reps: 2,
      prepare: async () => { if (await live() > 0) await remove() },
      run: restore,
    })
    await run({
      id: cases.quoted,
      what: `Delete a page of ${rows} blocks, one of them referenced from another page`,
      reps: 2,
      prepare: async () => {
        await restore()
        return (await scratchSiblings(bulk, 1, () => `Quoting ((${ids[5]}))`)).blocks[0]
      },
      run: async source => {
        await remove()
        if (source.peek()?.content !== 'Quoting Doomed 4') throw new Error('The deleted block was not inlined where it was quoted')
      },
    })
  }
}

/** Presses Delete in the bulk-delete dialog whenever it opens. */
const confirmDeletion = async (deletion: Promise<boolean>): Promise<void> => {
  let pending = true
  const deleted = deletion.finally(() => { pending = false })
  while (pending) {
    getDialogQueue()[0]?.finalize(true)
    await new Promise(resolve => setImmediate(resolve))
  }
  if (!await deleted) throw new Error('The selection was not deleted')
}

const selectionDeps = (bulk: Bulk, root: string, selectedBlocks: Block[]): MultiSelectModeDependencies => ({
  uiStateBlock: bulk.repo.block(root), selectedBlocks, anchorBlock: selectedBlocks[0], scopeRootId: root,
})

const selectionCases = async (bulk: Bulk): Promise<void> => {
  const {db, repo, manifest, run} = bulk
  // Wrapped as `getDefaultActionGroups` wraps it, which itself needs a window.
  const indent = applyToAllBlocksInSelection(
    bindBlockActionContext(ActionContextTypes.NORMAL_MODE, createSharedBlockActions({repo}).indentBlock))
  const gesture = new CustomEvent('bench')

  for (const count of [25, 100]) {
    const ids = (blocks: readonly Block[]) => blocks.map(block => block.id)
    await run({
      id: `bulk/delete-selection-${count}`,
      what: `Delete ${count} selected sibling blocks`,
      reps: 2,
      prepare: async () => (await scratchSiblings(bulk, count, n => `Row ${n}`)).blocks,
      run: async blocks => {
        await confirmDeletion(deleteBlocksThroughUi(blocks))
        expectCount('rows left', await liveCount(db, ids(blocks)), 0)
      },
    })
    let presses = 0
    await run({
      id: `bulk/undo-delete-selection-${count}`,
      what: `Press undo until ${count} blocks deleted as one selection are back`,
      reps: 2,
      probes: [{start: () => { presses = 0 }, stop: () => ({undoPresses: presses})}],
      prepare: async () => {
        const {blocks} = await scratchSiblings(bulk, count, n => `Row ${n}`)
        await confirmDeletion(deleteBlocksThroughUi(blocks))
        return ids(blocks)
      },
      run: async selected => {
        while (await liveCount(db, selected) < count) {
          if (!await repo.undo()) throw new Error('Nothing left to undo, and rows are still deleted')
          presses++
        }
      },
    })
    await run({
      id: `bulk/indent-selection-${count}`,
      what: `Indent ${count} selected sibling blocks`,
      reps: 2,
      prepare: () => scratchSiblings(bulk, count + 1, n => `Row ${n}`),
      run: async ({root, blocks: [above, ...selected]}) => {
        await indent.handler(selectionDeps(bulk, root, selected), gesture)
        const moved = await db.get<{n: number}>('SELECT count(*) AS n FROM blocks WHERE deleted = 0 AND parent_id = ?', [above.id])
        expectCount('indented rows', moved.n, count)
      },
    })
  }
  for (const count of [50, 200]) {
    await run({
      id: `bulk/tag-selection-${count}`,
      what: `Append a [[tag]] to ${count} selected blocks`,
      reps: 2,
      prepare: async () => (await scratchSiblings(bulk, count, n => `Row ${n}`)).blocks,
      run: async blocks => { expectCount('tagged', (await appendTagToBlocks(blocks, LINK)).updated, count) },
    })
    await run({
      id: `bulk/type-selection-${count}`,
      what: `Add a type with initial property values to ${count} selected blocks`,
      reps: 2,
      prepare: () => scratchSiblings(bulk, count, n => `Row ${n}`),
      run: async ({root, blocks}) => {
        await addWordCounterAction.blocks.handler(selectionDeps(bulk, root, blocks), gesture)
        const row = blocks.at(-1)?.peek()
        if (!row || !decodeRowProperty(row, typesProp).includes(WORD_COUNTER_TYPE)) throw new Error('The type was not added')
      },
    })
    await run({
      id: `bulk/find-replace-${count}`,
      what: `Find a word in the workspace and replace it in the ${count} blocks holding it`,
      reps: 2,
      prepare: async rep => {
        const word = `needle${count}x${rep}`
        await scratchSiblings(bulk, count, n => `Row ${n} ${word}`)
        return word
      },
      run: async word => {
        const options = {matchCase: false, wholeWord: false}
        const {matches} = await repo.runQuery<ContentSearchResult>(FIND_REPLACE_SEARCH_CONTENT_QUERY, {
          workspaceId: manifest.workspaceId, query: word, options,
        })
        const result = await repo.run<ApplyContentReplaceResult>(FIND_REPLACE_APPLY_CONTENT_REPLACE_MUTATOR, {
          workspaceId: manifest.workspaceId, find: word, replace: 'thread', options,
          items: matches.map(({blockId, originalContent}) => ({blockId, originalContent})),
        })
        expectCount('replaced', result.updatedBlocks, count)
      },
    })
  }
}

export const gestureCases = async (bulk: Bulk): Promise<void> => {
  await pasteCases(bulk)
  await importCases(bulk)
  await copyCases(bulk)
  await deleteCases(bulk)
  await selectionCases(bulk)
}

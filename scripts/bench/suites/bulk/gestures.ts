/** One user gesture over many blocks. Most run at two sizes, so a count that
 *  grows faster than the selection shows. */

import {ChangeScope} from '@/data/api'
import {typesProp} from '@/data/properties.js'
import type {Repo} from '@/data/repo.js'
import {decodeRowProperty} from '@/data/rowProperty.js'
import type {TestDb} from '@/data/test/createTestDb.js'
import {pasteMultilineText} from '@/paste/operations.js'
import {appendTagToBlocks} from '@/plugins/block-tagging/appendTag.js'
import {WORD_COUNTER_TYPE} from '@/plugins/character-counter/blockType.js'
import {addWordCounterAction} from '@/plugins/character-counter/actions.js'
import {FIND_REPLACE_APPLY_CONTENT_REPLACE_MUTATOR, FIND_REPLACE_SEARCH_CONTENT_QUERY} from '@/plugins/find-replace/dataExtension.js'
import type {ApplyContentReplaceResult, ContentSearchResult} from '@/plugins/find-replace/types.js'
import {importRoam} from '@/plugins/roam-import/import.js'
import type {RoamExport} from '@/plugins/roam-import/types.js'
import type {MultiSelectModeDependencies} from '@/shortcuts/types.js'
import {serializeSelectedBlocks} from '@/utils/copy.js'
import type {Bench} from '../../core/suite.js'
import type {OpenRepo} from '../../fixture/graph.js'

const LINK = 'Hub small'

const expectCount = (what: string, actual: number, expected: number): void => {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`)
}

export const liveCount = async (db: TestDb['db'], ids: readonly string[]): Promise<number> =>
  (await db.get<{n: number}>(
    'SELECT count(*) AS n FROM blocks WHERE deleted = 0 AND id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(ids)],
  )).n

/** An indented outline: sections of ten, three levels deep. Every fifth line
 *  links a page that exists. */
const outlineText = (lines: number, tag: string): string =>
  Array.from({length: lines}, (_, n) => {
    const depth = n % 10 === 0 ? 0 : n % 5 === 0 ? 1 : 2
    return `${'  '.repeat(depth)}- ${tag} line ${n}${n % 5 === 1 ? `, see [[${LINK}]]` : ''}`
  }).join('\n')

const scratchRoot = (repo: Repo): Promise<string> => repo.tx(
  tx => tx.create({workspaceId: repo.activeWorkspaceId!, parentId: null, orderKey: 'z0', content: 'Scratch'}),
  {scope: ChangeScope.BlockDefault})

const roamExport = (blocks: number, rep: number): RoamExport => {
  const perPage = 25
  const pages = blocks / perPage
  const title = (page: number) => `Import ${rep} of ${blocks}, page ${page % pages}`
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

export const gestureCases = async ({run, wanted}: Bench, {db, repo, manifest: {workspaceId}, probes, settle}: OpenRepo): Promise<void> => {
  const common = {reps: 2, warmup: 0, probes, settle}
  /** `count` sibling blocks under a root of their own, in order. */
  const siblings = async (count: number, text = (n: number) => `Row ${n}`) => {
    const root = await scratchRoot(repo)
    const blocks = await pasteMultilineText(Array.from({length: count}, (_, n) => `- ${text(n)}`).join('\n'), repo.block(root), repo)
    expectCount('siblings', blocks.length, count)
    return {root, blocks}
  }
  const liveNamed = async (pattern: string): Promise<string[]> => (await db.getAll<{id: string}>(
    'SELECT id FROM blocks WHERE deleted = 0 AND content LIKE ? ORDER BY id', [pattern])).map(({id}) => id)

  for (const lines of [250, 1000]) {
    await run({
      ...common, id: `paste-${lines}`,
      what: `Paste a ${lines}-line outline under a block; every fifth line links a page`,
      prepare: async rep => ({tag: `Pasted ${rep} of ${lines}`, target: repo.block(await scratchRoot(repo))}),
      run: ({tag, target}) => pasteMultilineText(outlineText(lines, tag), target, repo),
      landed: async ({tag}) => (await liveNamed(`${tag} line %`)).length === lines,
    })
  }
  for (const blocks of [250, 1000]) {
    await run({
      ...common, id: `roam-import-${blocks}`,
      what: `Import a Roam export of ${blocks} new blocks on ${blocks / 25} linked pages`,
      // A workspace's first import also sets up what every later one uses.
      reps: 1, warmup: 1,
      prepare: rep => roamExport(blocks, rep),
      run: async pages => {
        const summary = await importRoam(pages, repo, {workspaceId, currentUserId: repo.user.id})
        expectCount('imported blocks', summary.blocksWritten, blocks)
      },
      landed: async pages => (await db.get<{n: number}>(
        'SELECT count(*) AS n FROM blocks WHERE deleted = 0 AND parent_id IS NULL AND content IN (SELECT value FROM json_each(?))',
        [JSON.stringify(pages.map(({title}) => title))])).n === pages.length,
    })
  }
  for (const count of [25, 100]) {
    await run({
      ...common, id: `copy-selection-${count}`,
      what: `Serialize ${count} selected sibling blocks for the clipboard`,
      reps: 5,
      prepare: async () => (await siblings(count)).blocks.map(block => block.id),
      run: async ids => { expectCount('copied blocks', (await serializeSelectedBlocks(ids, repo)).blocks.length, count) },
    })
  }

  if (wanted('delete-quoted-page')) {
    const root = repo.block(await scratchRoot(repo))
    await pasteMultilineText(outlineText(375, 'Doomed'), root, repo)
    const page = await liveNamed('Doomed line %')
    // A line without a link: with one, the text inlined where it was quoted has
    // a reference to resolve.
    const [quoted] = await liveNamed('Doomed line 4')
    const quoting = (await siblings(1, () => `Quoting ((${quoted}))`)).blocks[0]
    await run({
      ...common, id: 'delete-quoted-page',
      what: 'Delete a page of 375 blocks, one of them referenced from another page',
      prepare: async () => {
        if (await liveCount(db, page) === 0) await repo.undo()
        expectCount('blocks to delete', await liveCount(db, page), 375)
        if (!quoting.peek()?.content.includes(quoted)) throw new Error('The quote was not restored')
      },
      run: () => root.delete(),
      landed: async () => await liveCount(db, page) === 0 && quoting.peek()?.content === 'Quoting Doomed line 4',
    })
  }

  for (const count of [50, 200]) {
    await run({
      ...common, id: `tag-selection-${count}`,
      what: `Append a [[tag]] to ${count} selected blocks`,
      prepare: async () => (await siblings(count)).blocks,
      run: blocks => appendTagToBlocks(blocks, LINK),
      landed: blocks => blocks.every(block => block.peek()?.content.includes(`[[${LINK}]]`)),
    })
    await run({
      ...common, id: `type-selection-${count}`,
      what: `Add a type with initial property values to ${count} selected blocks`,
      prepare: () => siblings(count),
      run: ({root, blocks}) => addWordCounterAction.blocks.handler({
        uiStateBlock: repo.block(root), selectedBlocks: blocks, anchorBlock: blocks[0], scopeRootId: root,
      } satisfies MultiSelectModeDependencies, new CustomEvent('bench')),
      landed: ({blocks}) => blocks.every(block => decodeRowProperty(block.peek()!, typesProp).includes(WORD_COUNTER_TYPE)),
    })
    await run({
      ...common, id: `find-replace-${count}`,
      what: `Find a word in the workspace and replace it in the ${count} blocks holding it`,
      prepare: async rep => {
        const word = `needle${count}x${rep}`
        return {word, blocks: (await siblings(count, n => `Row ${n} ${word}`)).blocks}
      },
      run: async ({word}) => {
        const options = {matchCase: false, wholeWord: false}
        const {matches} = await repo.runQuery<ContentSearchResult>(FIND_REPLACE_SEARCH_CONTENT_QUERY, {workspaceId, query: word, options})
        await repo.run<ApplyContentReplaceResult>(FIND_REPLACE_APPLY_CONTENT_REPLACE_MUTATOR, {
          workspaceId, find: word, replace: 'thread', options,
          items: matches.map(({blockId, originalContent}) => ({blockId, originalContent})),
        })
      },
      landed: ({blocks}) => blocks.every(block => block.peek()?.content.endsWith(' thread')),
    })
  }
}

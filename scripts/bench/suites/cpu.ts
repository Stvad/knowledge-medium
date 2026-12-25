/** The computation between a database answer and the screen, and the memory it
 *  leaves behind. A case makes many calls of one production function and also
 *  reports the time of one, as `usPerCall`. */

import {setFlagsFromString} from 'node:v8'
import {runInNewContext} from 'node:vm'
import {ChangeScope, type BlockData} from '@/data/api'
import {BlockCache} from '@/data/blockCache.js'
import {parseBlockRow, SELECT_BLOCK_COLUMNS_SQL, type BlockRow} from '@/data/blockSchema.js'
import {HandleStore, LoaderHandle} from '@/data/internals/handleStore.js'
import type {PropertySchemaResolver} from '@/data/internals/propertySchemaResolution.js'
import {keyBetween, keysBetween} from '@/data/orderKey.js'
import type {Repo} from '@/data/repo.js'
import {buildGroupedBacklinks, type GroupedBacklinkCandidate} from '@/plugins/grouped-backlinks/grouping.js'
import {parseBlockRefs, parseReferences} from '@/plugins/references/referenceParser.js'
import {searchLinkTargetIdCandidates} from '@/utils/linkTargetAutocomplete.js'
import {dropUnheldHandles, holdHandles} from '../core/handles.js'
import {CallProbe, type MeasureOptions} from '../core/measure.js'
import type {Bench, Suite} from '../core/suite.js'
import {withRepo, type OpenRepo} from '../fixture/graph.js'

const ROWS = 3000
/** Candidates one picker keystroke annotates. */
const PICKED = 10
const LEFT_PAGES = {reps: 3, warmup: 1, most: 50}
/** Handles as wide as an open row's, and one as wide as a list's. */
const WALKS = [{handles: 250, deps: 4}, {handles: 4000, deps: 4}, {handles: 1, deps: ROWS}]

/** A case whose `run` returns its own counts. */
const counted = <Calls extends string>(
  id: string, what: string, per: Calls, run: () => Record<Calls, number> & Record<string, number>,
): MeasureOptions<void> => {
  const calls = new CallProbe()
  return {id, what, per, probes: [calls], run: () => { for (const [name, n] of Object.entries(run())) calls.add(name, n) }}
}

const rowCases = (rows: readonly BlockRow[]): MeasureOptions<void>[] => {
  const data: BlockData[] = rows.map(parseBlockRow)
  const hydrate = (cache: BlockCache) => {
    for (const row of rows) cache.applyIfNewer(parseBlockRow(row), 'hydrate')
  }
  const warm = new BlockCache()
  hydrate(warm)
  return [
    counted('hydrate-new', 'Parse rows read from SQL into an empty cache', 'rows', () => {
      const cache = new BlockCache()
      hydrate(cache)
      return {rows: rows.length, written: cache.metrics.setSnapshotDedupMisses}
    }),
    counted('hydrate-cached', 'Read the same rows again: parsed, then refused by the cache', 'rows', () => {
      const before = warm.metrics.applyIfNewerHydrateRejected
      hydrate(warm)
      return {rows: rows.length, refused: warm.metrics.applyIfNewerHydrateRejected - before}
    }),
    counted('snapshot-same', 'Commit rows whose value is unchanged', 'rows', () => {
      const before = warm.metrics.setSnapshotDedupHits
      for (const block of data) warm.applyLocalWrite(block.id, block)
      return {rows: data.length, unchanged: warm.metrics.setSnapshotDedupHits - before}
    }),
    counted('references', 'Find the page and block references in every row', 'rows', () => ({
      rows: data.length,
      found: data.reduce((n, {content}) => n + parseReferences(content).length + parseBlockRefs(content).length, 0),
    })),
  ]
}

const typedKeys = (): MeasureOptions<void> => {
  const presses = 1000
  let last = ''
  return {
    id: 'keys-typed',
    what: `Press Enter ${presses} times in the middle of a list: each row goes before the same next one`,
    // The keys carry random jitter, and so does their length.
    probes: [{start: () => {}, stop: () => ({keys: presses}), gauges: () => ({lastKeyLength: last.length})}],
    run: () => {
      const [first, next] = keysBetween(null, null, 2)
      last = first
      for (let i = 0; i < presses; i++) {
        const key = keyBetween(last, next)
        if (key <= last || key >= next) throw new Error('A key left its gap')
        last = key
      }
    },
    per: 'keys',
  }
}

/** Sources of a page with many backlinks, each in three of as many groups as
 *  there are sources. Fixed, so no graph is needed. */
const grouping = (): MeasureOptions<void> => {
  const size = 1000
  const sources = Array.from({length: size}, (_, n) => `source-${n}`)
  const candidates = sources.flatMap((sourceId, n) => [0, 1, 2].map((step): GroupedBacklinkCandidate => {
    const group = (n + step) % size
    return {sourceId, groupId: `group-${group}`, groupLabel: `Group ${group}`, kind: 'ref'}
  }))
  return {
    ...counted('group-backlinks', `Group ${size} backlinks into ${size} overlapping groups`, 'sources', () => {
      const groups = buildGroupedBacklinks({targetIds: ['target'], sourceOrder: sources, candidates})
      const filed = groups.reduce((n, group) => n + (group.fallback ? 0 : group.sourceIds.length), 0)
      if (filed === 0) throw new Error('Nothing was grouped')
      return {sources: size, groups: groups.length, filed}
    }),
    reps: 3, warmup: 0,
  }
}

/** Checks open queries against writes none of them depends on. */
const matchUnrelated = async ({wanted, run}: Bench, {handles, deps}: typeof WALKS[number]): Promise<void> => {
  const id = `match-unrelated-${handles}x${deps}`
  if (!wanted(id)) return
  const store = new HandleStore()
  holdHandles(store)
  await Promise.all(Array.from({length: handles}, async (_, n) => {
    const handle = store.getOrCreate(`h${n}`, () => new LoaderHandle<number>({
      store, key: `h${n}`,
      loader: async ctx => {
        for (let d = 0; d < deps; d++) ctx.depend({kind: 'row', id: `h${n}-${d}`})
        return n
      },
    }))
    await handle.load()
  }))
  await run(counted(id, `Check ${handles} open queries, ${deps} dependencies each, against writes to other rows`, 'writes', () => {
    const before = store.metrics.handlesWalked
    for (let i = 0; i < 100; i++) store.invalidate({rowIds: [`other-${i}`], parentIds: ['other'], workspaceIds: ['ws']})
    if (store.metrics.handlesMatched > 0) throw new Error('An unrelated write matched')
    return {writes: 100, handlesWalked: store.metrics.handlesWalked - before}
  }))
}

/** Counts what the picker asks of the property definitions. Shadows the Repo's
 *  own method, so each case replaces the previous one's. */
const countFieldLookups = (repo: Repo, calls: CallProbe): void => {
  repo.propertySchemaResolverFor = workspaceId => {
    const resolver = Object.getPrototypeOf(repo).propertySchemaResolverFor.call(repo, workspaceId) as PropertySchemaResolver
    return Object.assign(Object.create(resolver) as PropertySchemaResolver, {
      resolveField: (fieldId: string) => {
        const found = resolver.resolveField(fieldId)
        calls.add(found.status === 'resolved' ? 'fieldsFound' : 'fieldsNotFound')
        return found
      },
    })
  }
}

/** One picker search whose results sit under a row reading `parent`. */
const picker = async (
  {wanted, run}: Bench, {repo, manifest: {workspaceId}, sql, settle}: OpenRepo, {id, what, parent, word}: Record<'id' | 'what' | 'parent' | 'word', string>,
): Promise<void> => {
  if (!wanted(id)) return
  await repo.tx(async tx => {
    const page = await tx.create({workspaceId, parentId: null, orderKey: 'z0', content: `Picker ${word}`})
    const parentId = await tx.create({workspaceId, parentId: page, orderKey: 'a0', content: parent})
    for (let i = 0; i < PICKED; i++) await tx.create({workspaceId, parentId, orderKey: `a${i}`, content: `${word} candidate ${i}`})
  }, {scope: ChangeScope.BlockDefault})
  await settle()
  const calls = new CallProbe()
  countFieldLookups(repo, calls)
  await run({
    id, what, probes: [sql, calls],
    // A query still held or just let go would answer from its last result.
    prepare: () => repo.handleStore.clear(),
    run: async () => {
      calls.add('candidates', (await searchLinkTargetIdCandidates(repo, {workspaceId, query: `${word} candidate`, limit: PICKED})).length)
    },
    landed: () => calls.stop().candidates === PICKED,
  })
}

const heapBytes = (() => {
  setFlagsFromString('--expose-gc')
  const collectGarbage = runInNewContext('gc') as () => void
  return (): number => {
    for (let i = 0; i < 4; i++) collectGarbage()
    return process.memoryUsage().heapUsed
  }
})()

/** Memory a cached block costs, while its page is open and once it is left.
 *  Every repetition reads other pages: a page read before is cached. */
const leftPages = async ({run}: Bench, {db, repo}: OpenRepo): Promise<void> => {
  const {reps, warmup, most} = LEFT_PAGES
  const all = await db.getAll<{id: string}>(`SELECT id FROM blocks WHERE parent_id IS NULL AND content LIKE 'Topic-%' ORDER BY id`)
  const each = Math.min(most, Math.floor(all.length / (reps + warmup)))
  const cached = () => repo.metrics().blockCache.setSnapshotDedupMisses
  let [heapBefore, cachedBefore, heapOpen, heapLeft, rows] = [0, 0, 0, 0, 0]
  await run({
    id: 'left-pages', what: `Read ${each} pages one after another, then let every query over them be collected`,
    reps, warmup,
    probes: [{
      reset: () => dropUnheldHandles(repo.handleStore),
      start: () => { [heapBefore, cachedBefore] = [heapBytes(), cached()] },
      stop: () => {
        heapOpen = heapBytes()
        dropUnheldHandles(repo.handleStore)
        heapLeft = heapBytes()
        rows = cached() - cachedBefore
        return {blocksCached: rows}
      },
      gauges: () => ({
        heapKbPerBlockOpen: (heapOpen - heapBefore) / rows / 1024,
        heapKbPerBlockLeft: (heapLeft - heapBefore) / rows / 1024,
      }),
    }],
    prepare: rep => all.slice(rep * each, (rep + 1) * each),
    run: async pages => {
      for (const page of pages) {
        for (const row of await repo.query.subtree({id: page.id, propertyChildren: 'all'}).load()) repo.block(row.id)
      }
    },
    landed: () => rows > each,
  })
}

const cpu: Suite = async bench => {
  await bench.run(typedKeys())
  await bench.run(grouping())
  for (const walk of WALKS) await matchUnrelated(bench, walk)
  await withRepo({blocks: bench.blocks}, async open => {
    // First: the later cases cache rows of its pages.
    await leftPages(bench, open)
    const rows = await open.db.getAll<BlockRow>(`SELECT ${SELECT_BLOCK_COLUMNS_SQL} FROM blocks WHERE deleted = 0 ORDER BY id LIMIT ${ROWS}`)
    for (const options of rowCases(rows)) await bench.run(options)
    await picker(bench, open, {
      id: 'pick-under-text', what: 'One picker search whose results sit under a line of text', parent: 'Plain parent', word: 'quokka',
    })
    await picker(bench, open, {
      id: 'pick-under-link', what: 'The same search, results under a row that is one page link', parent: '[[Hub small]]', word: 'numbat',
    })
  })
}

export default cpu

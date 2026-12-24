/** The computation between a database answer and the screen, and the memory it
 *  leaves behind. A case times many calls of one production function and
 *  reports the cost of one; the `cpu/app/…` cases count how often the running
 *  app makes such calls per page and per gesture. */

import {execFileSync} from 'node:child_process'
import {setFlagsFromString} from 'node:v8'
import {runInNewContext} from 'node:vm'
import {ChangeScope, type BlockData} from '@/data/api'
import {BlockCache} from '@/data/blockCache.js'
import {parseBlockRow, SELECT_BLOCK_COLUMNS_SQL, type BlockRow} from '@/data/blockSchema.js'
import {HandleStore, LoaderHandle} from '@/data/internals/handleStore.js'
import {jsonValuesEqual} from '@/data/internals/jsonCanonical.js'
import {keyBetween, keysBetween} from '@/data/orderKey.js'
import {typesProp} from '@/data/properties.js'
import type {Repo} from '@/data/repo.js'
import type {PropertySchemaResolver} from '@/data/internals/propertySchemaResolution.js'
import {parseBlockRefs, parseReferences} from '@/plugins/references/referenceParser.js'
import {searchLinkTargetIdCandidates} from '@/utils/linkTargetAutocomplete.js'
import {measure, type MeasureOptions} from '../core/measure.js'
import type {CaseResult} from '../core/report.js'
import {openGraph, openRepo, releaseRepo, settleRepo, type GraphManifest} from '../fixture/graph.js'
import {APP_CASES, type AppRequest} from './cpu/appCases.js'
import {CallProbe} from './cpu/callProbe.js'
import type {Suite} from '../core/suite.js'

const ROWS = 3000
/** An unsubscribed handle lives this long. */
const HANDLES_COLLECTED_MS = 5_500
/** Candidates one picker keystroke annotates. */
const PICKED = 10

interface Bench {
  repo: Repo
  manifest: GraphManifest
  rows: BlockRow[]
  data: BlockData[]
}

type Case = Omit<MeasureOptions<unknown>, 'id' | 'reps'> & {
  /** The count of calls one repetition makes, for the cost of one. */
  per?: string
}

const ensure = (held: boolean, what: string): void => {
  if (!held) throw new Error(what)
}

/** A case whose `run` reports its own counts, the first of them its calls. */
const counted = <Calls extends string>(what: string, per: Calls, run: () => Record<Calls, number> & Record<string, number>): Case => {
  const calls = new CallProbe()
  return {
    what,
    probes: [calls],
    run: () => { for (const [name, n] of Object.entries(run())) calls.add(name, n) },
    per,
  }
}

const rowCases = ({repo, manifest, rows, data}: Bench): Record<string, () => Case> => {
  const hydrate = (cache: BlockCache) => {
    for (const row of rows) cache.applyIfNewer(parseBlockRow(row), 'hydrate')
  }
  const warm = new BlockCache()
  hydrate(warm)
  return {
    'hydrate-new': () => counted('Parse rows read from SQL into an empty cache', 'rows', () => {
      const cache = new BlockCache()
      hydrate(cache)
      return {rows: rows.length, written: cache.metrics.setSnapshotDedupMisses}
    }),
    'hydrate-cached': () => counted('Read the same rows again: parsed, then refused by the cache', 'rows', () => {
      const before = warm.metrics.applyIfNewerHydrateRejected
      hydrate(warm)
      return {rows: rows.length, refused: warm.metrics.applyIfNewerHydrateRejected - before}
    }),
    'snapshot-same': () => counted('Commit rows whose value is unchanged', 'rows', () => {
      const before = warm.metrics.setSnapshotDedupHits
      for (const block of data) warm.applyLocalWrite(block.id, block)
      return {rows: data.length, unchanged: warm.metrics.setSnapshotDedupHits - before}
    }),
    'property-bags': () => counted('Compare every property bag with a copy of itself, as a write does', 'bags', () => {
      const same = data.filter((block, i) => jsonValuesEqual(block.properties, parseBlockRow(rows[i]).properties)).length
      ensure(same === data.length, 'A property bag differs from its own copy')
      return {bags: data.length}
    }),
    references: () => counted('Find the page and block references in every row', 'rows', () => ({
      rows: data.length,
      found: data.reduce((n, {content}) => n + parseReferences(content).length + parseBlockRefs(content).length, 0),
    })),
    'read-types': () => counted('Read the resolved `types` property of every row', 'reads', () => {
      for (const {id} of data) repo.block(id).get(typesProp)
      return {reads: data.length}
    }),
    'field-known': () => fieldCase(repo, manifest, 'Resolve the ids of property definitions',
      [...repo.propertyDefinitions!.definitionsByFieldId.keys()], 'resolved'),
    'field-unknown': () => fieldCase(repo, manifest, 'Ask whether ordinary block ids are property definitions',
      manifest.days.slice(0, 20).map(([, id]) => id), 'identity-unavailable'),
  }
}

const fieldCase = (repo: Repo, {workspaceId}: GraphManifest, what: string, ids: string[], expected: string): Case =>
  counted(what, 'ids', () => {
    const resolver = repo.propertySchemaResolverFor(workspaceId)
    ensure(ids.every(id => resolver.resolveField(id).status === expected), `A field id did not come back ${expected}`)
    return {ids: ids.length, declaredProperties: repo.propertyDefinitions!.seedsByKey.size}
  })

/** Shadows the Repo's own method, so each case replaces the previous one's. */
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

/** Rows a picker finds under one parent. */
const pickerCase = async ({repo, manifest: {workspaceId}}: Bench, what: string, parent: string, word: string): Promise<Case> => {
  await repo.tx(async tx => {
    const page = await tx.create({workspaceId, parentId: null, orderKey: 'z0', content: `Picker ${word}`})
    const parentId = await tx.create({workspaceId, parentId: page, orderKey: 'a0', content: parent})
    const keys = keysBetween(null, null, PICKED)
    for (const [i, orderKey] of keys.entries()) await tx.create({workspaceId, parentId, orderKey, content: `${word} candidate ${i}`})
  }, {scope: ChangeScope.BlockDefault})
  await settleRepo(repo)
  const calls = new CallProbe()
  return {
    what,
    probes: [calls],
    prepare: () => countFieldLookups(repo, calls),
    run: async () => {
      const found = await searchLinkTargetIdCandidates(repo, {workspaceId, query: `${word} candidate`, limit: PICKED})
      calls.add('candidates', found.length)
      ensure(found.length === PICKED, `The picker found ${found.length} of ${PICKED}`)
    },
  }
}

const orderKeyCases: Record<string, () => Case> = {
  'keys-bulk': () => counted('Keys for a run of new siblings between two others', 'keys', () => {
    const [from, to] = keysBetween(null, null, 2)
    return {keys: keysBetween(from, to, 1000).length}
  }),
  'keys-typed': () => {
    const calls = new CallProbe()
    return {
      what: 'Press Enter over and over in the middle of a list: each row goes before the same next one',
      probes: [calls],
      run: () => {
        const [first, next] = keysBetween(null, null, 2)
        let last = first
        for (let i = 0; i < 1000; i++) last = keyBetween(last, next)
        ensure(last > first && last < next, 'A key left its gap')
        calls.add('keys', 1000)
        calls.add('lastKeyLength', last.length)
      },
      per: 'keys',
    }
  },
}

const handleCases = ({data}: Bench): Record<string, () => Case> => {
  const handleOver = (store: HandleStore) => new LoaderHandle({
    store,
    key: 'rows',
    loader: async ctx => {
      for (const {id} of data) ctx.depend({kind: 'row', id})
      return data.length
    },
  })
  return {
    'depend-on-rows': () => {
      const calls = new CallProbe()
      return {
        what: 'Load a query that depends on every row it read',
        probes: [calls],
        run: async () => {
          const handle = handleOver(new HandleStore({schedule: () => () => {}}))
          await handle.load()
          ensure(handle.depCount() === data.length, 'A dependency was not kept')
          calls.add('dependencies', handle.depCount())
        },
        per: 'dependencies',
      }
    },
    'match-unrelated': () => {
      const store = new HandleStore({schedule: () => () => {}})
      const handle = store.getOrCreate('rows', () => handleOver(store))
      const calls = new CallProbe()
      return {
        what: 'Check that query against a write to some other row',
        probes: [calls],
        prepare: () => handle.load(),
        run: () => {
          for (let i = 0; i < 100; i++) store.invalidate({rowIds: [`other-${i}`]})
          ensure(store.metrics.handlesMatched === 0, 'An unrelated write matched')
          calls.add('writes', 100)
          calls.add('dependencies', data.length)
        },
        per: 'writes',
      }
    },
  }
}

const collectGarbage = (() => {
  setFlagsFromString('--expose-gc')
  return runInNewContext('gc') as () => void
})()

const heapBytes = (): number => {
  for (let i = 0; i < 4; i++) collectGarbage()
  return process.memoryUsage().heapUsed
}

/** Runs once: a second pass would find every row cached. */
const leftPages = async (id: string, blocks: number): Promise<CaseResult> => {
  const graph = await openGraph(blocks)
  const repo = openRepo(graph.db, graph.manifest.workspaceId)
  try {
    await repo.whenPropertyDefinitionsReady(graph.manifest.workspaceId)
    await settleRepo(repo)
    const pages = await graph.db.getAll<{id: string}>(
      `SELECT id FROM blocks WHERE parent_id IS NULL AND content LIKE 'Topic-%' ORDER BY id LIMIT 100`)
    const cached = () => repo.metrics().blockCache.setSnapshotDedupMisses
    const [heapBefore, cachedBefore] = [heapBytes(), cached()]
    const started = performance.now()
    for (const page of pages) {
      for (const row of await repo.query.subtree({id: page.id, propertyChildren: 'all'}).load()) repo.block(row.id)
    }
    const elapsed = performance.now() - started
    const heapOpen = heapBytes()
    await new Promise(resolve => setTimeout(resolve, HANDLES_COLLECTED_MS))
    const heapLeft = heapBytes()
    const rows = cached() - cachedBefore
    ensure(rows > pages.length, 'The pages were already cached')
    return {
      id,
      what: 'Read pages one after another, then let every query over them be collected',
      reps: 1,
      ms: {min: elapsed, median: elapsed, p95: elapsed},
      counts: {pages: pages.length, blocksCached: rows, handlesLeft: repo.metrics().handleStoreInventory.handleCount},
      gauges: {
        heapKbPerBlockOpen: (heapOpen - heapBefore) / rows / 1024,
        heapKbPerBlockLeft: (heapLeft - heapBefore) / rows / 1024,
      },
    }
  } finally {
    await releaseRepo(repo)
    await graph.cleanup()
  }
}

/** The app cases run in a process of their own: they need a window, which the
 *  other suites must not see, and the React Compiler, which this one lacks. */
const runApp = (request: AppRequest): CaseResult[] => {
  const output = execFileSync('node_modules/.bin/vite-node', [
    '--config', 'scripts/bench/vite.config.ts', 'scripts/bench/suites/cpu/app.ts', '--', JSON.stringify(request),
  ], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 26})
  return JSON.parse(output.slice(output.lastIndexOf('\n[{') + 1)) as CaseResult[]
}

const cpu: Suite = async ({blocks, reps, only}) => {
  const results: CaseResult[] = []
  const wanted = (name: string) => only(`cpu/${name}`)
  const run = async (name: string, {per, ...options}: Case) => {
    const result = await measure({...options, id: `cpu/${name}`, reps})
    results.push(per ? {...result, gauges: {usPerCall: result.ms.median * 1000 / result.counts[per]}} : result)
  }

  const graph = await openGraph(blocks)
  const repo = openRepo(graph.db, graph.manifest.workspaceId)
  try {
    await repo.whenPropertyDefinitionsReady(graph.manifest.workspaceId)
    const rows = await graph.db.getAll<BlockRow>(`SELECT ${SELECT_BLOCK_COLUMNS_SQL} FROM blocks WHERE deleted = 0 ORDER BY id LIMIT ${ROWS}`)
    await repo.query.subtree({id: graph.manifest.longPage, propertyChildren: 'all'}).load()
    const bench: Bench = {repo, manifest: graph.manifest, rows, data: rows.map(parseBlockRow)}
    await Promise.all(bench.data.map(({id}) => repo.load(id)))

    for (const [name, make] of Object.entries({...rowCases(bench), ...orderKeyCases, ...handleCases(bench)})) {
      if (wanted(name)) await run(name, make())
    }
    if (wanted('pick-under-text')) {
      await run('pick-under-text', await pickerCase(bench, 'One picker search whose results sit under a line of text', 'Plain parent', 'quokka'))
    }
    if (wanted('pick-under-link')) {
      await run('pick-under-link', await pickerCase(bench, 'The same search, results under a row that is one page link', '[[Hub small]]', 'numbat'))
    }
  } finally {
    await releaseRepo(repo)
    await graph.cleanup()
  }
  if (wanted('left-pages')) results.push(await leftPages('cpu/left-pages', blocks))
  const appCases = APP_CASES.filter(wanted)
  if (appCases.length) results.push(...runApp({blocks, reps, cases: appCases}))
  return results
}

export default cpu

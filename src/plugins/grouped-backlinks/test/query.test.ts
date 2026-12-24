// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChangeScope, type BlockReference } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { Repo } from '@/data/repo'
import type { BlockCache } from '@/data/blockCache'
import { parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { createTestRepo } from '@/data/test/createTestRepo'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate'
import { resolveFacetRuntimeSync, type AppExtension } from '@/facets/facet.js'
import { kernelDataExtension } from '@/data/kernelDataExtension.js'
import { typesProp } from '@/data/properties.js'
import { seedType } from '@/data/api'
import {
  definitionSeedsFacet,
  invalidationRulesFacet,
  propertyEditorOverridesFacet,
  queriesFacet,
  typeSeedsFacet,
} from '@/data/facets.js'
import { resolvePropertyDisplay } from '@/components/propertyEditors/defaults.js'
import {readValuePresets} from '@/data/valuePresetRegistry'
import { backlinksForBlockQuery } from '@/plugins/backlinks/query.js'
import { referencesInvalidationRule } from '@/plugins/references/invalidation.js'
import {
  GROUPED_BACKLINKS_FOR_BLOCK_QUERY,
} from '../query.ts'
import { groupedBacklinksPlugin } from '../index.ts'
import { groupedBacklinksDataExtension } from '../dataExtension.ts'
import { groupedBacklinksDefaultsUi } from '../propertyEditorOverride.ts'
import {
  groupedBacklinksDefaultsProp,
  groupedBacklinksOverridesProp,
  INITIAL_GROUPED_BACKLINKS_CONFIG,
  mergeGroupedBacklinksConfig,
} from '../config.ts'

const WS = 'ws-1'

const backlinksQueryInvalidationExtension: AppExtension = [
  queriesFacet.of(backlinksForBlockQuery, {source: 'backlinks'}),
  invalidationRulesFacet.of(referencesInvalidationRule, {source: 'references'}),
]

interface Harness {
  h: TestDb
  repo: Repo
  cache: BlockCache
}

const setup = async (): Promise<Harness> => {
  // Shared DB opened once per file, reset between tests; fresh Repo per test.
  await resetTestDb(sharedDb.db)
  const h = sharedDb
  const { repo, cache } = createTestRepo({
    db: h.db,
    user: {id: 'user-1'},
    extensions: [
      backlinksQueryInvalidationExtension,
      groupedBacklinksDataExtension,
    ],
  })
  return {h, repo, cache}
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { env = await setup() })

const create = async (args: {
  id: string
  content?: string
  parentId?: string | null
  orderKey?: string
  references?: BlockReference[]
  types?: readonly string[]
}) => {
  await env.repo.tx(async tx => {
    await tx.create({
      id: args.id,
      workspaceId: WS,
      parentId: args.parentId ?? null,
      orderKey: args.orderKey ?? `key-${args.id}`,
      content: args.content ?? args.id,
      references: args.references ?? [],
    })
    if (args.types && args.types.length > 0) {
      await tx.setProperty(args.id, typesProp, args.types)
    }
  }, {scope: ChangeScope.BlockDefault})
}

const sorted = (ids: readonly string[]) => [...ids].sort()

/** Opens the target's panel, and returns a check of its group labels, which
 *  only its subscription keeps current. */
const watchTarget = async () => {
  const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id: 'target'})
  let labels: string[] = []
  onTestFinished(handle.subscribe(value => { labels = value.groups.map(group => group.label) }))
  await handle.load()
  return async (expected: string[]) => {
    await vi.waitFor(() => expect(labels).toEqual(expected))
    // A load still in flight re-runs on ANY write, which would hide a
    // missing dependency from the next step.
    await handle.loadFresh()
    expect(labels).toEqual(expected)
  }
}

describe('groupedBacklinksDataExtension query', () => {
  it('contributes groupedBacklinks.forBlock through queriesFacet', () => {
    const runtime = resolveFacetRuntimeSync(groupedBacklinksDataExtension)
    const queries = runtime.read(queriesFacet)

    expect(queries.get(GROUPED_BACKLINKS_FOR_BLOCK_QUERY)).toBeDefined()
  })

  it('contributes grouped backlinks property seeds', () => {
    const runtime = resolveFacetRuntimeSync(groupedBacklinksDataExtension)
    const seeds = runtime.read(definitionSeedsFacet)

    expect(seeds).toEqual(expect.arrayContaining([
      groupedBacklinksDefaultsProp,
      groupedBacklinksOverridesProp,
    ]))
    expect(groupedBacklinksDefaultsProp.defaultValue).toEqual(INITIAL_GROUPED_BACKLINKS_CONFIG)
  })

  it('contributes a custom property UI for grouped backlinks defaults', () => {
    const runtime = resolveFacetRuntimeSync(groupedBacklinksPlugin)
    const schemas = new Map([[groupedBacklinksDefaultsProp.name, groupedBacklinksDefaultsProp]])
    const uis = runtime.read(propertyEditorOverridesFacet)

    expect(uis.get(groupedBacklinksDefaultsProp.seedKey)).toBe(groupedBacklinksDefaultsUi)
    expect(resolvePropertyDisplay({
      name: groupedBacklinksDefaultsProp.name,
      encodedValue: INITIAL_GROUPED_BACKLINKS_CONFIG,
      schemas,
      override: uis.get(groupedBacklinksDefaultsProp.seedKey),
      presets: readValuePresets(runtime),
    }).Editor).toBe(groupedBacklinksDefaultsUi.Editor)
  })

  it('groups backlinks by common direct references and merges singletons into Other', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'topic-a', content: 'Topic A'})
    await create({id: 'topic-b', content: 'Topic B'})
    await create({
      id: 'src-a1',
      references: [{id: 'target', alias: 'T'}, {id: 'topic-a', alias: 'A'}],
    })
    await create({
      id: 'src-a2',
      references: [{id: 'target', alias: 'T'}, {id: 'topic-a', alias: 'A'}],
    })
    await create({
      id: 'src-b',
      references: [{id: 'target', alias: 'T'}, {id: 'topic-b', alias: 'B'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.total).toBe(3)
    expect(out.groups.map(group => group.label)).toEqual(['Topic A', 'Other'])
    expect(sorted(out.groups[0].sourceIds)).toEqual(['src-a1', 'src-a2'])
    expect(out.groups[1]).toMatchObject({fallback: true})
    expect(out.groups[1].sourceIds).toEqual(['src-b'])
  })

  it('groups backlinks by references on ancestor blocks', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'parent', references: [{id: 'project', alias: 'Project'}]})
    await create({
      id: 'child-1',
      parentId: 'parent',
      references: [{id: 'target', alias: 'T'}],
    })
    await create({
      id: 'child-2',
      parentId: 'parent',
      references: [{id: 'target', alias: 'T'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.groups.map(group => group.label)).toEqual(['Project'])
    expect(sorted(out.groups[0].sourceIds)).toEqual(['child-1', 'child-2'])
  })

  it('uses the containing root page as grouping context', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'page', content: 'Page'})
    await create({
      id: 'child-1',
      parentId: 'page',
      references: [{id: 'target', alias: 'T'}],
    })
    await create({
      id: 'child-2',
      parentId: 'page',
      references: [{id: 'target', alias: 'T'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.groups.map(group => group.label)).toEqual(['Page'])
    expect(sorted(out.groups[0].sourceIds)).toEqual(['child-1', 'child-2'])
  })

  it('primes member (source) rows into the cache', async () => {
    // Members are resolved as ids (core.typedBlockIds), so their own rows stay
    // unhydrated until a lazy entry loads them. Group-header actions (e.g. the
    // daily-notes "spread" button) gate visibility on each member's content via
    // `block.peek()`, so the query primes those rows. Proven by evicting the
    // members to a cold-cache state, then asserting the query re-hydrates them.
    //
    // The members are parented under `container` (not top-level): a root-level
    // member would become a 'root' grouping candidate and get hydrated as a
    // group block anyway, masking whether the prime ran. Nested members are
    // neither group blocks nor ancestors, so ONLY the prime hydrates them.
    await create({id: 'target', content: 'Target'})
    await create({id: 'topic', content: 'Topic'})
    await create({id: 'container', content: 'Container'})
    await create({
      id: 'src-1',
      parentId: 'container',
      content: 'do the thing [[target]] [[topic]]',
      references: [{id: 'target', alias: 'target'}, {id: 'topic', alias: 'topic'}],
    })
    await create({
      id: 'src-2',
      parentId: 'container',
      content: 'another one [[target]] [[topic]]',
      references: [{id: 'target', alias: 'target'}, {id: 'topic', alias: 'topic'}],
    })

    // Evict the members to a cold-cache state (they were cached by `create`),
    // mirroring a fresh render where only their ids are known. Same idiom as
    // the sibling `core.childIds { hydrate }` prime test.
    env.cache.deleteSnapshot('src-1')
    env.cache.deleteSnapshot('src-2')
    expect(env.cache.getSnapshot('src-1')).toBeUndefined()
    expect(env.cache.getSnapshot('src-2')).toBeUndefined()

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()
    expect(out.total).toBe(2)

    expect(env.cache.getSnapshot('src-1')?.content).toBe('do the thing [[target]] [[topic]]')
    expect(env.cache.getSnapshot('src-2')?.content).toBe('another one [[target]] [[topic]]')
  })

  it('groups incoming property references by source field even for a singleton source', async () => {
    await create({id: 'target', content: 'Target'})
    await create({
      id: 'src',
      references: [{id: 'target', alias: 'target', sourceField: 'reviewer'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.total).toBe(1)
    expect(out.groups).toEqual([{
      groupId: 'field:reviewer',
      label: 'reviewer',
      sourceIds: ['src'],
      fallback: false,
      blockId: null,
    }])
  })

  it('orders source-field groups by normal priority while keeping singleton groups', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({
      id: 'src-field',
      references: [{id: 'target', alias: 'target', sourceField: 'reviewer'}],
    })
    await create({
      id: 'src-project-1',
      references: [{id: 'target', alias: 'T'}, {id: 'project', alias: 'Project'}],
    })
    await create({
      id: 'src-project-2',
      references: [{id: 'target', alias: 'T'}, {id: 'project', alias: 'Project'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.groups.map(group => group.label)).toEqual(['Project', 'reviewer'])
    expect(out.groups.find(group => group.label === 'reviewer')).toEqual({
      groupId: 'field:reviewer',
      label: 'reviewer',
      sourceIds: ['src-field'],
      fallback: false,
      blockId: null,
    })
    expect(out.groups.find(group => group.label === 'Project')?.blockId).toBe('project')
  })

  it('does not offer a block whose id spells a synthetic group id as a group', async () => {
    await create({id: 'target', content: 'Target'})
    // Sync can deliver a block with any id.
    await create({id: 'field:reviewer', content: 'Planted'})
    for (const id of ['src-ref-1', 'src-ref-2']) {
      await create({id, references: [{id: 'target', alias: 'T'}, {id: 'field:reviewer', alias: 'Planted'}]})
    }
    await create({id: 'src-field', references: [{id: 'target', alias: 'target', sourceField: 'reviewer'}]})

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.groups.find(group => group.label === 'reviewer')).toMatchObject({blockId: null, sourceIds: ['src-field']})
    expect(out.groups.some(group => group.blockId === 'field:reviewer')).toBe(false)
    const groupIds = out.groups.map(group => group.groupId)
    expect(new Set(groupIds).size).toBe(groupIds.length)
  })

  it('keeps two source fields from the same source to the same target distinct', async () => {
    await create({id: 'target', content: 'Target'})
    await create({
      id: 'src',
      references: [
        {id: 'target', alias: 'target', sourceField: 'reviewer'},
        {id: 'target', alias: 'target', sourceField: 'blocked-by'},
      ],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.total).toBe(1)
    expect(out.groups.map(group => group.label)).toEqual(['blocked-by', 'reviewer'])
    expect(out.groups.map(group => group.sourceIds)).toEqual([['src'], ['src']])
  })

  it('does not inherit source-field groups from ancestor property references', async () => {
    await create({id: 'target', content: 'Target'})
    await create({
      id: 'parent',
      content: 'Parent',
      references: [{id: 'target', alias: 'target', sourceField: 'reviewer'}],
    })
    await create({
      id: 'child',
      parentId: 'parent',
      references: [{id: 'target', alias: 'T'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    }).load()

    expect(out.total).toBe(2)
    expect(out.groups).toEqual([
      {
        groupId: 'field:reviewer',
        label: 'reviewer',
        sourceIds: ['parent'],
        fallback: false,
        blockId: null,
      },
      {
        groupId: '__grouped_backlinks_other__',
        label: 'Other',
        sourceIds: ['child'],
        fallback: true,
        blockId: null,
      },
    ])
  })

  it('applies include/remove filters before grouping and honors high priority config', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'topic', content: 'Topic'})
    await create({id: 'done', content: 'DONE'})
    await create({
      id: 'src-1',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'topic', alias: 'Topic'},
      ],
    })
    await create({
      id: 'src-2',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'topic', alias: 'Topic'},
      ],
    })
    await create({
      id: 'src-done',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'topic', alias: 'Topic'},
        {id: 'done', alias: 'DONE'},
      ],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
      filter: {
        include: [{scope: 'ancestor', referencedBy: {id: 'project'}}],
        exclude: [{scope: 'ancestor', referencedBy: {id: 'done'}}],
      },
      groupingConfig: {
        highPriorityTags: ['Project'],
        lowPriorityTags: [],
        excludedTags: [],
        excludedPatterns: [],
      },
    }).load()

    expect(out.total).toBe(2)
    expect(out.groups.map(group => group.label)).toEqual(['Project'])
    expect(sorted(out.groups[0].sourceIds)).toEqual(['src-1', 'src-2'])
  })

  it('returns a coherent render snapshot with unfiltered sources and parents for grouped sources', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'done', content: 'DONE'})
    await create({id: 'page', content: 'Page'})
    await create({id: 'section', parentId: 'page', content: 'Section'})
    await create({
      id: 'visible',
      parentId: 'section',
      references: [{id: 'target', alias: 'T'}, {id: 'project', alias: 'Project'}],
    })
    await create({
      id: 'hidden',
      references: [{id: 'target', alias: 'T'}, {id: 'done', alias: 'DONE'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
      filter: {
        exclude: [{scope: 'ancestor', referencedBy: {id: 'done'}}],
      },
      groupingConfig: {
        highPriorityTags: ['Project'],
        lowPriorityTags: [],
        excludedTags: [],
        excludedPatterns: [],
      },
    }).load()

    expect(out.total).toBe(1)
    expect(sorted(out.unfilteredSourceIds)).toEqual(['hidden', 'visible'])
    expect(out.groups.map(group => group.sourceIds)).toEqual([['visible']])
    expect(out.sourceParents).toEqual([{
      sourceId: 'visible',
      parentIds: ['page', 'section'],
    }])
  })

  it('surfaces singleton high-priority groups at the top instead of folding them into Other', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'topic', content: 'Topic'})
    await create({
      id: 'src-solo',
      references: [{id: 'target', alias: 'T'}, {id: 'project', alias: 'Project'}],
    })
    await create({
      id: 'src-topic-1',
      references: [{id: 'target', alias: 'T'}, {id: 'topic', alias: 'Topic'}],
    })
    await create({
      id: 'src-topic-2',
      references: [{id: 'target', alias: 'T'}, {id: 'topic', alias: 'Topic'}],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
      groupingConfig: {
        highPriorityTags: ['Project'],
        lowPriorityTags: [],
        excludedTags: [],
        excludedPatterns: [],
      },
    }).load()

    expect(out.total).toBe(3)
    expect(out.groups.map(group => group.label)).toEqual(['Project', 'Topic'])
    expect(out.groups[0].sourceIds).toEqual(['src-solo'])
    expect(sorted(out.groups[1].sourceIds)).toEqual(['src-topic-1', 'src-topic-2'])
  })

  it('does not treat include filters as grouping priority', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'topic', content: 'Topic'})
    await create({
      id: 'src-1',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'topic', alias: 'Topic'},
      ],
    })
    await create({
      id: 'src-2',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'topic', alias: 'Topic'},
      ],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
      filter: {
        include: [{scope: 'ancestor', referencedBy: {id: 'project'}}],
      },
    }).load()

    expect(out.groups.map(group => group.label)).toEqual(['Topic'])
  })

  it('uses grouped backlink config for low priority and exclusions', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'task', content: 'task'})
    await create({id: 'done', content: 'DONE'})
    await create({
      id: 'src-1',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'task', alias: 'task'},
        {id: 'done', alias: 'DONE'},
      ],
    })
    await create({
      id: 'src-2',
      references: [
        {id: 'target', alias: 'T'},
        {id: 'project', alias: 'Project'},
        {id: 'task', alias: 'task'},
        {id: 'done', alias: 'DONE'},
      ],
    })

    const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
      groupingConfig: {
        highPriorityTags: [],
        lowPriorityTags: ['task'],
        excludedTags: ['DONE'],
        excludedPatterns: [],
      },
    }).load()

    expect(out.groups.map(group => group.label)).toEqual(['Project'])
  })

  it('merges local overrides over workspace defaults per field', () => {
    const merged = mergeGroupedBacklinksConfig(
      {
        highPriorityTags: ['Workspace High'],
        lowPriorityTags: ['Workspace Low'],
        excludedTags: ['Workspace Hidden'],
        excludedPatterns: ['^workspace$'],
      },
      {
        highPriorityTags: ['Local High'],
        excludedPatterns: [],
      },
    )

    expect(merged).toEqual({
      highPriorityTags: ['Local High'],
      lowPriorityTags: ['Workspace Low'],
      excludedTags: ['Workspace Hidden'],
      excludedPatterns: [],
    })
  })

  it('re-resolves when an ancestor gains a grouping reference', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({id: 'parent'})
    await create({
      id: 'child-1',
      parentId: 'parent',
      references: [{id: 'target', alias: 'T'}],
    })
    await create({
      id: 'child-2',
      parentId: 'parent',
      references: [{id: 'target', alias: 'T'}],
    })
    const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    })
    const fired: string[][] = []
    handle.subscribe((value) => {
      fired.push(value.groups.map(group => group.label))
    })
    await vi.waitFor(() => expect(fired).toEqual([['parent']]))

    await env.repo.tx(tx => tx.update('parent', {
      references: [{id: 'project', alias: 'Project'}],
    }), {scope: ChangeScope.BlockDefault})

    await vi.waitFor(() => {
      expect(fired).toEqual([['parent'], ['Project']])
    })
  })

  it('does not re-resolve when a backlink source content changes without reference changes', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'project', content: 'Project'})
    await create({
      id: 'src-1',
      references: [{id: 'target', alias: 'T'}, {id: 'project', alias: 'Project'}],
    })
    await create({
      id: 'src-2',
      references: [{id: 'target', alias: 'T'}, {id: 'project', alias: 'Project'}],
    })

    const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    })
    const fired: string[][] = []
    handle.subscribe((value) => {
      fired.push(value.groups.map(group => group.label))
    })
    await vi.waitFor(() => expect(fired).toEqual([['Project']]))

    // A content-only edit on a source must not re-project the grouping.
    await env.repo.tx(
      tx => tx.update('src-1', {content: 'source content edited'}),
      {scope: ChangeScope.BlockDefault},
    )
    // Tracer-bullet: a reference change DOES re-resolve. Deleting src-2 drops
    // the 2-member 'Project' group below minGroupSize, so the lone remaining
    // source falls into the 'Other' fallback. Asserting `fired` ends at
    // exactly [['Project'], ['Other']] proves the content edit emitted nothing
    // in between — robust against the loader's structural-diff dedup, which
    // would let a same-value re-resolve slip past a bare timeout.
    await env.repo.tx(
      tx => tx.delete('src-2'),
      {scope: ChangeScope.BlockDefault},
    )
    await vi.waitFor(() => expect(fired.at(-1)).toEqual(['Other']))
    expect(fired).toEqual([['Project'], ['Other']])
  })

  it('re-resolves when a source moves to a different root grouping context', async () => {
    await create({id: 'target', content: 'Target'})
    await create({id: 'page-a', content: 'Page A'})
    await create({id: 'page-b', content: 'Page B'})
    await create({
      id: 'src-1',
      parentId: 'page-a',
      references: [{id: 'target', alias: 'T'}],
    })
    await create({
      id: 'src-2',
      parentId: 'page-a',
      references: [{id: 'target', alias: 'T'}],
    })

    const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    })
    const fired: string[][] = []
    handle.subscribe((value) => {
      fired.push(value.groups.map(group => group.label))
    })
    await vi.waitFor(() => expect(fired).toEqual([['Page A']]))

    await env.repo.tx(
      tx => tx.move('src-1', {parentId: 'page-b', orderKey: 'key-src-1-moved'}),
      {scope: ChangeScope.BlockDefault},
    )

    await vi.waitFor(() => {
      expect(fired[fired.length - 1]).toEqual(['Other'])
    })
  })

  it('shows a parent that arrives after the source, in whichever workspace', async () => {
    await create({id: 'target', content: 'Target'})
    for (const n of [1, 2]) {
      await create({id: `parent-${n}`})
      await create({id: `src-${n}`, parentId: `parent-${n}`, references: [{id: 'target', alias: 'T'}]})
      await env.repo.tx(tx => tx.delete(`parent-${n}`), {scope: ChangeScope.BlockDefault})
    }
    const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({workspaceId: WS, id: 'target'})
    onTestFinished(handle.subscribe(() => {}))
    const parents = async () => {
      const {sourceParents} = await handle.loadFresh()
      return Object.fromEntries(sourceParents.map(({sourceId, parentIds}) => [sourceId, parentIds]))
    }
    expect(await parents()).toEqual({'src-1': [], 'src-2': []})
    const arrive = async (id: string, workspaceId: string) => {
      await env.h.db.execute('UPDATE blocks SET deleted = 0, workspace_id = ? WHERE id = ?', [workspaceId, id])
      const row = await env.h.db.get<BlockRow>('SELECT * FROM blocks WHERE id = ?', [id])
      applySyncInvalidation(env.cache, env.repo.handleStore, new Map([[id, {before: null, after: parseBlockRow(row)}]]),
        env.repo.facetRuntime!.read(invalidationRulesFacet))
    }
    await arrive('parent-1', WS)
    expect(await parents()).toEqual({'src-1': ['parent-1'], 'src-2': []})
    await arrive('parent-2', 'ws-2')
    expect(await parents()).toEqual({'src-1': ['parent-1'], 'src-2': ['parent-2']})
  })

  it('re-resolves when an intermediate (non-root, non-group) ancestor gains a reference', async () => {
    // Three-level chain: root → mid (intermediate) → src1/src2.
    // mid is neither the root (so not emitted as a 'root' group)
    // nor does it have refs initially (so not a 'ref' group).
    // Two sources share the same chain so 'Tag' is a multi-source
    // group when mid gains the ref — avoids the singleton→Other merge
    // that would obscure the invalidation signal.
    await create({id: 'target', content: 'Target'})
    await create({id: 'tag', content: 'Tag'})
    await create({id: 'root'})
    await create({id: 'mid', parentId: 'root'})
    await create({
      id: 'src1',
      parentId: 'mid',
      references: [{id: 'target', alias: 'T'}],
    })
    await create({
      id: 'src2',
      parentId: 'mid',
      references: [{id: 'target', alias: 'T'}],
    })

    const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    })
    const fired: string[][] = []
    handle.subscribe((value) => {
      fired.push(value.groups.map(group => group.label))
    })
    await vi.waitFor(() => expect(fired.length).toBeGreaterThan(0))
    const initialGroups = fired[fired.length - 1]
    expect(initialGroups).not.toContain('Tag')

    await env.repo.tx(tx => tx.update('mid', {
      references: [{id: 'tag', alias: 'Tag'}],
    }), {scope: ChangeScope.BlockDefault})

    await vi.waitFor(() => {
      // 'Tag' is now in mid's refs and applies to both sources → appears as a group.
      expect(fired[fired.length - 1]).toContain('Tag')
    })
  })

  it('re-resolves when a new source gains a reference to the target', async () => {
    // Verifies the typed-blocks reference channel dep is registered
    // on THIS handle, not lost in a sub-query call. A fresh block
    // that didn't exist at resolve time must wake the handle when it
    // adds a ref to the target.
    await create({id: 'target', content: 'Target'})
    await create({id: 'tag', content: 'Tag'})
    await create({id: 'orphan', references: [{id: 'tag', alias: 'Tag'}]})

    const handle = env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
      workspaceId: WS,
      id: 'target',
    })
    const fired: number[] = []
    handle.subscribe((value) => { fired.push(value.total) })
    await vi.waitFor(() => expect(fired).toEqual([0]))

    await env.repo.tx(tx => tx.update('orphan', {
      references: [
        {id: 'target', alias: 'T'},
        {id: 'tag', alias: 'Tag'},
      ],
    }), {scope: ChangeScope.BlockDefault})

    await vi.waitFor(() => {
      expect(fired[fired.length - 1]).toBe(1)
    })
  })

  // groupWith expansion: when a context block C declares `groupWith:: [[X]]`,
  // any backlink whose context chain includes C also gets X as a group
  // candidate. Mirrors roam-date's `addAttributeGroups`
  // (linked-reference-groups/datalog-groups.ts). The realistic use case is
  // *multiple* declaring blocks pointing to a common umbrella group — the
  // umbrella accumulates more members than any individual declarer and wins
  // the consume-largest pass.
  describe('groupWith expansion', () => {
    const setupUmbrella = async () => {
      // taxes, investments, banking → groupWith finance.
      // Three backlinks each reference a different declaring block, so
      // taxes/investments/banking are each size 1 (below minGroupSize), and
      // Finance accumulates all three into a size-3 group.
      await create({id: 'target', content: 'Target'})
      await create({id: 'finance', content: 'Finance'})
      for (const id of ['taxes', 'investments', 'banking']) {
        const label = id[0].toUpperCase() + id.slice(1)
        await create({
          id,
          content: label,
          references: [{id: 'finance', alias: 'Finance', sourceField: 'groupWith'}],
        })
      }
      await create({
        id: 'src-taxes',
        references: [{id: 'target', alias: 'T'}, {id: 'taxes', alias: 'Taxes'}],
      })
      await create({
        id: 'src-investments',
        references: [{id: 'target', alias: 'T'}, {id: 'investments', alias: 'Investments'}],
      })
      await create({
        id: 'src-banking',
        references: [{id: 'target', alias: 'T'}, {id: 'banking', alias: 'Banking'}],
      })
    }

    it('surfaces an umbrella group when multiple declaring blocks share a groupWith target', async () => {
      await setupUmbrella()

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const financeGroup = out.groups.find(group => group.label === 'Finance')
      expect(financeGroup).toBeDefined()
      expect(financeGroup!.blockId).toBe('finance')
      expect(sorted(financeGroup!.sourceIds))
        .toEqual(['src-banking', 'src-investments', 'src-taxes'])
    })

    it('expands groupWith when the declaring block is reached via an ancestor', async () => {
      await create({id: 'target', content: 'Target'})
      await create({id: 'finance', content: 'Finance'})
      for (const id of ['taxes', 'investments']) {
        const label = id[0].toUpperCase() + id.slice(1)
        await create({
          id,
          content: label,
          references: [{id: 'finance', alias: 'Finance', sourceField: 'groupWith'}],
        })
      }
      await create({id: 'parent-taxes', references: [{id: 'taxes', alias: 'Taxes'}]})
      await create({id: 'parent-investments', references: [{id: 'investments', alias: 'Investments'}]})
      await create({
        id: 'child-taxes',
        parentId: 'parent-taxes',
        references: [{id: 'target', alias: 'T'}],
      })
      await create({
        id: 'child-investments',
        parentId: 'parent-investments',
        references: [{id: 'target', alias: 'T'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const financeGroup = out.groups.find(group => group.label === 'Finance')
      expect(financeGroup).toBeDefined()
      expect(sorted(financeGroup!.sourceIds)).toEqual(['child-investments', 'child-taxes'])
    })

    it('does not chain groupWith transitively', async () => {
      // taxes/investments/banking → finance → money. Backlinks reach
      // Finance via the one-hop expansion but should NOT reach Money.
      await create({id: 'target', content: 'Target'})
      await create({id: 'money', content: 'Money'})
      await create({
        id: 'finance',
        content: 'Finance',
        references: [{id: 'money', alias: 'Money', sourceField: 'groupWith'}],
      })
      for (const id of ['taxes', 'investments', 'banking']) {
        const label = id[0].toUpperCase() + id.slice(1)
        await create({
          id,
          content: label,
          references: [{id: 'finance', alias: 'Finance', sourceField: 'groupWith'}],
        })
      }
      await create({
        id: 'src-taxes',
        references: [{id: 'target', alias: 'T'}, {id: 'taxes', alias: 'Taxes'}],
      })
      await create({
        id: 'src-investments',
        references: [{id: 'target', alias: 'T'}, {id: 'investments', alias: 'Investments'}],
      })
      await create({
        id: 'src-banking',
        references: [{id: 'target', alias: 'T'}, {id: 'banking', alias: 'Banking'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const labels = out.groups.map(group => group.label)
      expect(labels).toContain('Finance')
      expect(labels).not.toContain('Money')
    })

    it('respects excludedTags when expanding groupWith', async () => {
      await setupUmbrella()

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
        groupingConfig: {
          highPriorityTags: [],
          lowPriorityTags: [],
          excludedTags: ['Finance'],
          excludedPatterns: [],
        },
      }).load()

      expect(out.groups.map(group => group.label)).not.toContain('Finance')
    })

    it('does not emit the target block itself as a groupWith group', async () => {
      // Edge case: taxes declares groupWith:: target. We're viewing target's
      // backlinks, so target must not appear as one of its own groups.
      await create({id: 'target', content: 'Target'})
      await create({
        id: 'taxes',
        content: 'Taxes',
        references: [{id: 'target', alias: 'Target', sourceField: 'groupWith'}],
      })
      await create({
        id: 'src-1',
        references: [{id: 'target', alias: 'T'}, {id: 'taxes', alias: 'Taxes'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      expect(out.groups.map(group => group.groupId)).not.toContain('target')
    })
  })

  // Type enrichment: for each distinct context block C the main query
  // surfaced, contribute the type names of (A) C itself and (B) blocks
  // C references one hop out. Mirrors the future migration of Roam's
  // `isa` to typed-block membership: backlinks that share an "is-a"
  // semantic type — even when no single peer ref unifies them —
  // accumulate under that type name.
  describe('a referenced block that is not there', () => {
    // On pages of their own, so nothing but the shared reference groups them.
    const linkFromPages = async (references: readonly BlockReference[]) => {
      await create({id: 'target', content: 'Target'})
      for (const n of [1, 2]) {
        await create({id: `page-${n}`})
        await create({id: `src-${n}`, parentId: `page-${n}`, references: [{id: 'target', alias: 'T'}, ...references]})
      }
    }
    const kinds = [['typed', ['page']], ['untyped', []]] as const

    it.each(kinds)('groups again once a deleted %s block is back by undo', async (_, types) => {
      env.repo.setActiveWorkspaceId(WS)
      await create({id: 'tag', types})
      await linkFromPages([{id: 'tag', alias: 'Tag'}])
      const shows = await watchTarget()
      await shows(['tag'])
      await env.repo.mutate.delete({id: 'tag'})
      await shows(['Other'])
      await env.repo.undo()
      await shows(['tag'])
    })

    it.each(kinds)('groups once an absent %s block arrives after the backlinks', async (_, types) => {
      await linkFromPages([{id: 'tag', alias: 'Tag'}])
      const shows = await watchTarget()
      await shows(['Other'])
      await create({id: 'tag', types})
      await shows(['tag'])
    })

    it.each(kinds)('groups once the %s block a tag is grouped with arrives', async (_, types) => {
      await linkFromPages([])
      for (const n of [1, 2]) {
        await create({id: `tag-${n}`, references: [{id: 'umbrella', alias: 'U', sourceField: 'groupWith'}]})
        await env.repo.tx(tx => tx.update(`src-${n}`, {
          references: [{id: 'target', alias: 'T'}, {id: `tag-${n}`, alias: 'Tag'}],
        }), {scope: ChangeScope.BlockDefault})
      }
      const shows = await watchTarget()
      await shows(['Other'])
      await create({id: 'umbrella', types})
      await shows(['umbrella'])
    })

    it('groups once the block moves into the workspace', async () => {
      await create({id: 'tag'})
      await linkFromPages([{id: 'tag', alias: 'Tag'}])
      const moveTag = async (workspaceId: string) => {
        const before = await env.repo.load('tag')
        await env.h.db.execute('UPDATE blocks SET workspace_id = ? WHERE id = ?', [workspaceId, 'tag'])
        applySyncInvalidation(env.cache, env.repo.handleStore, new Map([
          ['tag', {before, after: {...before!, workspaceId}}],
        ]), env.repo.facetRuntime!.read(invalidationRulesFacet))
      }
      const shows = await watchTarget()
      await moveTag('ws-2')
      await shows(['Other'])
      await moveTag(WS)
      await shows(['tag'])
    })
  })

  describe('type enrichment', () => {
    it('surfaces a type group from the root context block\'s own types', async () => {
      // Two backlinks parented by a project-typed page. The page's content
      // would never group them on its own (root kind is low-priority), but
      // its `types: ['project']` lifts them into a 'project' group.
      await create({id: 'target', content: 'Target'})
      await create({id: 'project-page', content: 'Acme Rollout', types: ['project']})
      for (const id of ['src-1', 'src-2']) {
        await create({
          id,
          parentId: 'project-page',
          references: [{id: 'target', alias: 'T'}],
        })
      }

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const projectGroup = out.groups.find(group => group.label === 'project')
      expect(projectGroup).toBeDefined()
      expect(projectGroup!.groupId).toBe('type:project')
      expect(projectGroup!.blockId).toBeNull()
      expect(sorted(projectGroup!.sourceIds)).toEqual(['src-1', 'src-2'])
    })

    it('surfaces an umbrella type group across distinct typed refs', async () => {
      // alice / bob / carol each have type ['person']. Each is referenced
      // by exactly one backlink — individual person refs would each be
      // singletons (below minGroupSize), but 'person' from Path A on the
      // alice/bob/carol context blocks accumulates all three.
      await create({id: 'target', content: 'Target'})
      await create({id: 'alice', content: 'Alice', types: ['person']})
      await create({id: 'bob', content: 'Bob', types: ['person']})
      await create({id: 'carol', content: 'Carol', types: ['person']})
      await create({
        id: 'src-alice',
        references: [{id: 'target', alias: 'T'}, {id: 'alice', alias: 'Alice'}],
      })
      await create({
        id: 'src-bob',
        references: [{id: 'target', alias: 'T'}, {id: 'bob', alias: 'Bob'}],
      })
      await create({
        id: 'src-carol',
        references: [{id: 'target', alias: 'T'}, {id: 'carol', alias: 'Carol'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const personGroup = out.groups.find(group => group.label === 'person')
      expect(personGroup).toBeDefined()
      expect(personGroup!.groupId).toBe('type:person')
      expect(sorted(personGroup!.sourceIds))
        .toEqual(['src-alice', 'src-bob', 'src-carol'])
    })

    it('uses types of blocks referenced by context blocks (Path B, one hop out)', async () => {
      // The context block (an "alice-notes" page) refs alice; alice has
      // type ['person']. alice itself is NOT a context block — only the
      // notes page is — so Path A on the notes page yields nothing.
      // Path B (types of refs from the notes page) is what produces the
      // 'person' candidate. Three distinct notes/persons keep individual
      // refs below minGroupSize so 'person' is the only viable group.
      await create({id: 'target', content: 'Target'})
      await create({id: 'alice', content: 'Alice', types: ['person']})
      await create({id: 'bob', content: 'Bob', types: ['person']})
      await create({id: 'carol', content: 'Carol', types: ['person']})
      await create({
        id: 'alice-notes',
        content: 'Alice notes',
        references: [{id: 'alice', alias: 'Alice'}],
      })
      await create({
        id: 'bob-notes',
        content: 'Bob notes',
        references: [{id: 'bob', alias: 'Bob'}],
      })
      await create({
        id: 'carol-notes',
        content: 'Carol notes',
        references: [{id: 'carol', alias: 'Carol'}],
      })
      await create({
        id: 'meeting-alice',
        content: 'Meeting w/ Alice',
        references: [{id: 'alice-notes', alias: 'Alice notes'}],
      })
      await create({
        id: 'meeting-bob',
        content: 'Meeting w/ Bob',
        references: [{id: 'bob-notes', alias: 'Bob notes'}],
      })
      await create({
        id: 'meeting-carol',
        content: 'Meeting w/ Carol',
        references: [{id: 'carol-notes', alias: 'Carol notes'}],
      })
      await create({
        id: 'src-alice',
        parentId: 'meeting-alice',
        references: [{id: 'target', alias: 'T'}],
      })
      await create({
        id: 'src-bob',
        parentId: 'meeting-bob',
        references: [{id: 'target', alias: 'T'}],
      })
      await create({
        id: 'src-carol',
        parentId: 'meeting-carol',
        references: [{id: 'target', alias: 'T'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const personGroup = out.groups.find(group => group.label === 'person')
      expect(personGroup).toBeDefined()
      expect(personGroup!.groupId).toBe('type:person')
      expect(sorted(personGroup!.sourceIds))
        .toEqual(['src-alice', 'src-bob', 'src-carol'])
    })

    describe('as types change', () => {
      const setTypes = (types: readonly string[], ...ids: string[]) => env.repo.tx(async tx => {
        for (const id of ids) await tx.setProperty(id, typesProp, types)
      }, {scope: ChangeScope.BlockDefault})

      /** Two backlinks with nothing in common but the shape of their context:
       *  each sits on a page of its own, which references a note, which
       *  references a block. Types on one of those levels group them. */
      const openPanel = async ({people = ['person-1', 'person-2']} = {}) => {
        await create({id: 'target', content: 'Target'})
        await create({id: 'plain'})
        for (const id of people) await create({id})
        for (const n of [1, 2]) {
          await create({id: `note-${n}`, references: [{id: `person-${n}`, alias: `P${n}`}]})
          await create({id: `page-${n}`, references: [{id: `note-${n}`, alias: `N${n}`}]})
          await create({id: `src-${n}`, parentId: `page-${n}`, references: [{id: 'target', alias: 'T'}]})
        }
        return watchTarget()
      }

      it.each([
        ['the pages the backlinks are on', ['page-1', 'page-2']],
        ['blocks a context references', ['note-1', 'note-2']],
        ['blocks one more reference out', ['person-1', 'person-2']],
      ])('follows %s gaining a first type and losing it', async (_, ids) => {
        const shows = await openPanel()
        await shows(['Other'])
        await setTypes(['kind'], ...ids)
        await shows(['kind'])
        await setTypes([], ids[0])
        await shows(['Other'])
      })

      it('follows a typed block being deleted and coming back', async () => {
        const shows = await openPanel()
        await setTypes(['kind'], 'person-1', 'person-2')
        await shows(['kind'])
        await env.repo.tx(tx => tx.delete('person-1'), {scope: ChangeScope.BlockDefault})
        await shows(['Other'])
        await env.repo.tx(tx => tx.restore('person-1'), {scope: ChangeScope.BlockDefault})
        await shows(['kind'])
      })

      it('follows a deleted page coming back above a backlink that stayed', async () => {
        const shows = await openPanel()
        await setTypes(['kind'], 'page-1', 'page-2')
        await shows(['kind'])
        // Deletes the one block: a tombstone over a live child, as sync can leave.
        await env.repo.tx(tx => tx.delete('page-1'), {scope: ChangeScope.BlockDefault})
        await shows(['Other'])
        await env.repo.tx(tx => tx.restore('page-1'), {scope: ChangeScope.BlockDefault})
        await shows(['kind'])
      })

      it('follows a typed block arriving for a reference that had none', async () => {
        const shows = await openPanel({people: ['person-1']})
        await setTypes(['kind'], 'person-1')
        await shows(['Other'])
        await create({id: 'person-2', types: ['kind']})
        await shows(['kind'])
      })

      it('follows a referenced context block changing its own references', async () => {
        const shows = await openPanel()
        await setTypes(['kind'], 'person-1', 'plain')
        await shows(['Other'])
        await env.repo.tx(tx => tx.update('note-2', {references: [{id: 'plain', alias: 'Plain'}]}),
          {scope: ChangeScope.BlockDefault})
        await shows(['kind'])
      })

      it('is not woken by types elsewhere in the workspace', async () => {
        const shows = await openPanel()
        await shows(['Other'])
        const before = env.repo.handleStore.metrics.loaderInvalidations
        await setTypes(['kind'], 'plain')
        await create({id: 'new-page', types: ['kind']})
        await env.repo.tx(tx => tx.delete('new-page'), {scope: ChangeScope.BlockDefault})
        expect(env.repo.handleStore.metrics.loaderInvalidations).toBe(before)

        await setTypes(['kind'], 'person-1', 'person-2')
        await shows(['kind'])
      })
    })

    it('respects excludedTags on type labels', async () => {
      await create({id: 'target', content: 'Target'})
      await create({id: 'alice', content: 'Alice', types: ['person']})
      await create({id: 'bob', content: 'Bob', types: ['person']})
      await create({
        id: 'src-alice',
        references: [{id: 'target', alias: 'T'}, {id: 'alice', alias: 'Alice'}],
      })
      await create({
        id: 'src-bob',
        references: [{id: 'target', alias: 'T'}, {id: 'bob', alias: 'Bob'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
        groupingConfig: {
          highPriorityTags: [],
          lowPriorityTags: [],
          excludedTags: ['person'],
          excludedPatterns: [],
        },
      }).load()

      expect(out.groups.map(group => group.label)).not.toContain('person')
    })

    it('resolves user-defined type ids via typeSeedsFacet to a label', async () => {
      // User-defined types store the block-type block's id in `types`,
      // not its label. In production the label comes from `typeSeedsFacet`
      // — kernel-contributed types ride in at extension build, and
      // user-defined types are materialized into the facet by
      // `UserTypesService`. The resolver reads the facet at resolve
      // time; we register a TypeContribution directly here to stand
      // in for that materialization.
      env.repo.setFacetRuntime(resolveFacetRuntimeSync([
        kernelDataExtension,
        backlinksQueryInvalidationExtension,
        groupedBacklinksDataExtension,
        typeSeedsFacet.of(
          seedType({seedKey: 'test/type/person-type-block', revision: 1, id: 'person-type-block', label: 'Person'}),
          {source: 'test'},
        ),
      ]))

      await create({id: 'target', content: 'Target'})
      await create({id: 'alice', content: 'Alice', types: ['person-type-block']})
      await create({id: 'bob', content: 'Bob', types: ['person-type-block']})
      await create({
        id: 'src-alice',
        references: [{id: 'target', alias: 'T'}, {id: 'alice', alias: 'Alice'}],
      })
      await create({
        id: 'src-bob',
        references: [{id: 'target', alias: 'T'}, {id: 'bob', alias: 'Bob'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      const personGroup = out.groups.find(group => group.label === 'Person')
      expect(personGroup).toBeDefined()
      expect(personGroup!.groupId).toBe('type:person-type-block')
      expect(sorted(personGroup!.sourceIds)).toEqual(['src-alice', 'src-bob'])
    })

    it('does not require the typed block itself to be a candidate', async () => {
      // Sanity: type strings never collide with a block id, so the
      // self-target guard on block-id-based groups (`groupId === targetId`)
      // doesn't accidentally drop type candidates even when the target's
      // own id matches a possible groupId prefix.
      await create({id: 'target', content: 'Target', types: ['note']})
      await create({
        id: 'src-1',
        references: [{id: 'target', alias: 'T'}],
      })
      await create({
        id: 'src-2',
        references: [{id: 'target', alias: 'T'}],
      })

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      // 'target' itself is a context block of its content-backlinks (refs
      // with source_field=''), and its types should land as a candidate.
      const noteGroup = out.groups.find(group => group.label === 'note')
      expect(noteGroup).toBeDefined()
      expect(noteGroup!.groupId).toBe('type:note')
      expect(sorted(noteGroup!.sourceIds)).toEqual(['src-1', 'src-2'])
    })
  })

  describe('property value backlinks', () => {
    const seedDefinitionAndFieldRow = async () => {
      await create({id: 'target', content: 'Target'})
      await create({id: 'defn', content: 'status'})
      await env.h.db.execute(
        `INSERT OR IGNORE INTO block_types (block_id, workspace_id, type)
         VALUES ('defn', ?, 'property-schema')`,
        [WS],
      )
      await create({id: 'owner', content: 'Owner'})
      await env.repo.tx(async tx => {
        await tx.create({
          id: 'field', workspaceId: WS, parentId: 'owner', orderKey: 'a0',
          content: '::((defn))', referenceTargetId: 'defn',
        })
        await tx.create({
          id: 'value', workspaceId: WS, parentId: 'field', orderKey: 'a0',
          content: '[[Target]]', references: [{id: 'target', alias: 'Target'}],
        })
        await tx.create({
          id: 'nested-note', workspaceId: WS, parentId: 'value', orderKey: 'a0',
          content: 'A note linking to [[Target]]', references: [{id: 'target', alias: 'Target'}],
        })
      }, {scope: ChangeScope.BlockDefault})
      await create({id: 'ordinary', references: [{id: 'target', alias: 'Target'}]})
    }

    const setFlip = (state: string) =>
      env.h.db.execute(
        `INSERT OR REPLACE INTO workspaces
           (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
         VALUES (?, 'test ws', 'user-1', 1, 1, 'none', NULL, ?)`,
        [WS, state],
      )

    it('includes property value and nested sources in the grouped results', async () => {
      await seedDefinitionAndFieldRow()
      await setFlip('children')

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      expect(sorted(out.unfilteredSourceIds)).toEqual(['nested-note', 'ordinary', 'value'])
    })

    it('includes property value and nested sources in an un-flipped workspace', async () => {
      await seedDefinitionAndFieldRow()

      const out = await env.repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
        workspaceId: WS,
        id: 'target',
      }).load()

      expect(sorted(out.unfilteredSourceIds)).toEqual(['nested-note', 'ordinary', 'value'])
    })
  })
})

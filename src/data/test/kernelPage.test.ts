// @vitest-environment node

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, seedType, type BlockData } from '@/data/api'
import { DeterministicIdCrossWorkspaceError } from '@/data/api/errors'
import { PAGE_TYPE } from '@/data/blockTypes'
import { aliasesProp, typesProp } from '@/data/properties'
import { BLOCKS_SYNCED_RAW_TABLE, blockToSyncedRowParams } from '@/data/blockSchema'
import { typeSeedsFacet } from '@/data/facets'
import {
  getOrCreateKernelPage,
  kernelPageBlockId,
} from '@/data/kernelPage'
import { getOrCreateMigrationsPage, migrationsPageBlockId } from '@/data/migrationsPage'
import { getOrCreateRecentsPage, recentsPageBlockId } from '@/data/recentsPage'
import { Repo } from '@/data/repo'
import { createTestRepo } from '@/data/test/createTestRepo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'

const WS = 'ws-kernel-page'
const FOO_PAGE_TYPE = 'panel:foo'
const FOO_PAGE_NS = '6f9b1f4c-2a0a-4f6e-9e1c-1c9f5b0d2e90'

interface Harness {
  h: TestDb
  repo: Repo
}

const setup = async (): Promise<Harness> => {
  await resetTestDb(sharedDb.db)
  const h = sharedDb
  // Install a runtime that registers the synthetic marker type alongside
  // kernel data so addTypeInTx will accept it.
  const { repo } = createTestRepo({
    db: h.db,
    user: {id: 'user-1'},
    extensions: [
      typeSeedsFacet.of(seedType({seedKey: 'test/type/panel-foo', revision: 1, id: FOO_PAGE_TYPE, label: 'Foo'}), {source: 'test'}),
    ],
  })
  repo.setActiveWorkspaceId(WS)
  return {h, repo}
}

let sharedDb: TestDb
let env: Harness
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { env = await setup() })
afterEach(() => { env.repo.stopSyncObserver(); vi.restoreAllMocks() })

/** A live page carrying PAGE_TYPE and its alias but NO marker type — built
 *  damaged rather than created-then-damaged, so no repair path launders it on
 *  the way in. */
const seedPageMissingMarker = async (repo: Repo): Promise<string> => {
  const id = kernelPageBlockId(WS, FOO_PAGE_NS)
  const snapshot = repo.snapshotTypeRegistries()
  await repo.tx(async tx => {
    await tx.create({id, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Foo'})
    await tx.setProperty(id, aliasesProp, ['Foo'])
    await repo.addTypeInTx(tx, id, PAGE_TYPE, {}, snapshot)
  }, {scope: ChangeScope.BlockDefault})
  return id
}

describe('getOrCreateKernelPage', () => {
  it('creates a deterministic page tagged with PAGE_TYPE plus the marker type', async () => {
    const page = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
      markerType: FOO_PAGE_TYPE,
    })

    expect(page.id).toBe(kernelPageBlockId(WS, FOO_PAGE_NS))
    expect(page.peek()?.content).toBe('Foo')
    expect(page.peekProperty(aliasesProp)).toEqual(['Foo'])
    expect(page.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
  })

  it('restores a soft-deleted kernel page with both type tags reinstated', async () => {
    const page = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
      markerType: FOO_PAGE_TYPE,
    })
    await env.repo.tx(async tx => { await tx.delete(page.id) }, {scope: ChangeScope.BlockDefault})

    const restored = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
      markerType: FOO_PAGE_TYPE,
    })

    expect(restored.peek()?.deleted).toBe(false)
    expect(restored.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
    expect(restored.peekProperty(aliasesProp)).toEqual(['Foo'])
  })

  it('tags PAGE_TYPE alone when the page has no marker (the Journal shape)', async () => {
    const page = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
      markerType: null,
    })

    expect(page.peekProperty(typesProp)).toEqual([PAGE_TYPE])
  })

  /**
   * The repair of a LIVE page, one test per leg of `needsRepair`.
   *
   * Neither leg was pinned by anything above: create covers the empty id,
   * restore covers the tombstone, and the cross-workspace tests never get as
   * far as repairing. Delete either leg and the suite stayed green — while a
   * page that lost its marker type is invisible to every `types`-indexed query
   * that looks for it (including this function's own repair check, which reads
   * the same list), and one that lost its alias is unreachable by name.
   *
   * Both fixtures are built damaged rather than created-then-damaged: a repair
   * path that ran on the way in would launder the damage before the assertion.
   */
  describe('repairing a live page in this workspace', () => {
    it('re-tags a marker type the page has lost', async () => {
      // PAGE_TYPE only — the marker is what a caller queries for, and its
      // absence is exactly the state no query can report.
      await seedPageMissingMarker(env.repo)

      const page = await getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })

      expect(page.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
      expect(page.peekProperty(aliasesProp)).toEqual(['Foo'])
      expect(page.peek()?.content).toBe('Foo')
    })

    it('re-claims an alias the page has lost, keeping any the user added', async () => {
      const id = kernelPageBlockId(WS, FOO_PAGE_NS)
      const snapshot = env.repo.snapshotTypeRegistries()
      await env.repo.tx(async tx => {
        await tx.create({id, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Foo'})
        // Both types present, so this isolates the alias leg — and a second
        // name the user chose, to pin that repair MERGES rather than replaces.
        await tx.setProperty(id, aliasesProp, ['My Foo'])
        await env.repo.addTypeInTx(tx, id, PAGE_TYPE, {}, snapshot)
        await env.repo.addTypeInTx(tx, id, FOO_PAGE_TYPE, {}, snapshot)
      }, {scope: ChangeScope.BlockDefault})

      const page = await getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })

      expect(page.peekProperty(aliasesProp)).toEqual(['Foo', 'My Foo'])
    })

    /** Lands a row through sync apply, which skips the uniqueness trigger —
     *  the only way two live blocks come to claim one name. */
    const putSynced = async (blockId: string, createdAt: number, aliases: string[], types: string[]) => {
      const row: BlockData = {
        id: blockId,
        workspaceId: WS,
        parentId: null,
        orderKey: 'a0',
        content: blockId === kernelPageBlockId(WS, FOO_PAGE_NS) ? 'Foo' : 'Remote claimant',
        properties: {[aliasesProp.name]: aliases, [typesProp.name]: types},
        references: [],
        createdAt,
        updatedAt: createdAt,
        userUpdatedAt: createdAt,
        createdBy: 'remote',
        updatedBy: 'remote',
        deleted: false,
      }
      await sharedDb.db.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql, blockToSyncedRowParams(row))
    }

    it('keeps a sync-co-owned canonical alias while repairing its marker and preserving its custom alias', async () => {
      env.repo.startSyncObserver()
      const id = kernelPageBlockId(WS, FOO_PAGE_NS)
      // The kernel page sorts first by created_at, so a LIMIT 1 lookup
      // incorrectly sees only itself.
      await putSynced(id, 10, ['Foo', 'My Foo'], [PAGE_TYPE])
      await putSynced('remote-foo-claimant', 20, ['Foo'], [])
      await env.repo.flushSyncObserver()

      const claimants = await sharedDb.db.get<{count: number}>(
        'SELECT COUNT(*) AS count FROM block_aliases WHERE workspace_id = ? AND alias = ?',
        [WS, 'Foo'],
      )
      expect(claimants.count).toBe(2)
      const observedClaims = await env.repo.tx(async tx => ({
        oldest: await tx.aliasLookup('Foo', WS),
        all: await tx.aliasClaimants('Foo', WS),
      }), {scope: ChangeScope.BlockDefault})
      expect(observedClaims.oldest?.id).toBe(id)
      expect(observedClaims.all.map(claimant => claimant.id)).toEqual([id, 'remote-foo-claimant'])
      expect(await env.repo.load(id)).toMatchObject({
        properties: {[aliasesProp.name]: ['Foo', 'My Foo']},
      })

      const page = await getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })

      // The page already holds Foo, so keeping it is not a new claim and the
      // repair need not release its own name to commit.
      expect(page.peekProperty(aliasesProp)).toEqual(['Foo', 'My Foo'])
      expect(page.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
      expect((await env.repo.load('remote-foo-claimant'))?.properties[aliasesProp.name]).toEqual(['Foo'])
      const remainingFooClaimants = await sharedDb.db.get<{count: number}>(
        'SELECT COUNT(*) AS count FROM block_aliases WHERE workspace_id = ? AND alias = ?',
        [WS, 'Foo'],
      )
      expect(remainingFooClaimants.count).toBe(2)
    })

    it('re-claims a lost canonical alias without releasing a custom one a synced block co-claims', async () => {
      env.repo.startSyncObserver()
      const id = kernelPageBlockId(WS, FOO_PAGE_NS)
      await putSynced(id, 10, ['My Foo'], [PAGE_TYPE, FOO_PAGE_TYPE])
      await putSynced('remote-foo-claimant', 20, ['My Foo'], [])
      await env.repo.flushSyncObserver()

      const page = await getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })

      expect(page.peekProperty(aliasesProp)).toEqual(['Foo', 'My Foo'])
      const myFooClaimants = await sharedDb.db.get<{count: number}>(
        'SELECT COUNT(*) AS count FROM block_aliases WHERE workspace_id = ? AND alias = ?',
        [WS, 'My Foo'],
      )
      expect(myFooClaimants.count).toBe(2)
    })
  })


  describe('on a read-only workspace', () => {
    const readOnlyRepo = () => {
      const { repo } = createTestRepo({
        db: sharedDb.db,
        user: {id: 'user-1'},
        isReadOnly: true,
        extensions: [
          typeSeedsFacet.of(seedType({seedKey: 'test/type/panel-foo', revision: 1, id: FOO_PAGE_TYPE, label: 'Foo'}), {source: 'test'}),
        ],
      })
      repo.setActiveWorkspaceId(WS)
      return repo
    }

    it('writes NOTHING when the page is absent', async () => {
      // The kernel already refuses the write (`BlockDefault` is
      // `readOnly: 'reject'`, and the commit pipeline throws `ReadOnlyError`).
      // What this pins is that we don't ATTEMPT it — without the guard, a
      // viewer opening a kernel-page surface gets an unhandled rejection out
      // of an action handler. Asserted on the call, not on the absence of a
      // rendered thing, which would pass for a dozen unrelated reasons.
      const repo = readOnlyRepo()
      const tx = vi.spyOn(repo, 'tx')

      const page = await getOrCreateKernelPage(repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })

      expect(tx).not.toHaveBeenCalled()
      expect(page.id).toBe(kernelPageBlockId(WS, FOO_PAGE_NS))
      expect(await repo.load(page.id)).toBeNull()
    })

    it('still RESOLVES a page the owner already created', async () => {
      // The ordinary viewer case: the id is deterministic, so a synced page
      // comes back normally. Skipping the writes must not break reading.
      await getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })

      const repo = readOnlyRepo()
      const page = await getOrCreateKernelPage(repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })
      await page.load()

      expect(page.peek()?.content).toBe('Foo')
      expect(page.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
    })

    it('still refuses a FOREIGN occupant at this id', async () => {
      // Being unable to write is not the same as being entitled to read. A
      // read-only session is exactly as exposed to a colliding derived id, and
      // returning the handle unchecked would hand the caller another
      // workspace's block under this workspace's identity — the read analogue
      // of the write this function already refuses.
      const id = kernelPageBlockId(WS, FOO_PAGE_NS)
      await env.repo.tx(async tx => {
        await tx.create({
          id, workspaceId: 'other-workspace', parentId: null, orderKey: 'a0',
          content: 'someone else\'s page',
        }, {systemMint: true})
      }, {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

      const repo = readOnlyRepo()
      await expect(getOrCreateKernelPage(repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })).rejects.toThrow(DeterministicIdCrossWorkspaceError)
    })

    it('still rejects a malformed spec, rather than silently no-op-ing', async () => {
      // The author-facing validation has to fire whichever session runs it.
      const repo = readOnlyRepo()
      await expect(getOrCreateKernelPage(repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo',
      } as unknown as Parameters<typeof getOrCreateKernelPage>[2]))
        .rejects.toThrow(/markerType is required/)
    })
  })

  it('rejects an omitted markerType by name, rather than failing at the tagger', async () => {
    // The cast is the point: TypeScript already requires the field, so this
    // pins the guard for the callers the type does not reach — a dynamic
    // extension is transpiled, not typechecked. Without it, `undefined` flows
    // into `addTypeInTx` and surfaces as "type id undefined is not
    // registered", which sends the author off to add a type seed instead of
    // to the field they left out.
    await expect(getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
    } as unknown as Parameters<typeof getOrCreateKernelPage>[2]))
      .rejects.toThrow(/markerType is required/)
  })

  /** This helper is extension-facing, so the namespace is chosen by code the
   *  app does not control. Both reads that can find an occupant select on id
   *  alone, and what they feed rewrites properties or undeletes rows — so a
   *  foreign occupant must stop the call rather than be adopted. */
  describe('a row at this id belonging to another workspace', () => {
    const OTHER_WS = 'ws-someone-else'
    const foreignRow = async (deleted: boolean): Promise<string> => {
      const id = kernelPageBlockId(WS, FOO_PAGE_NS)
      await env.repo.tx(async tx => {
        await tx.create({
          id, workspaceId: OTHER_WS, parentId: null, orderKey: 'a0',
          content: 'someone else\'s page',
        })
        if (deleted) await tx.delete(id)
      }, {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})
      return id
    }

    it('is refused rather than repaired', async () => {
      const id = await foreignRow(false)

      await expect(getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })).rejects.toThrow(DeterministicIdCrossWorkspaceError)

      // Untouched: no alias claimed, no type tagged, content as it was.
      const row = await env.repo.load(id)
      expect(row?.workspaceId).toBe(OTHER_WS)
      expect(row?.content).toBe('someone else\'s page')
      expect(row?.properties[aliasesProp.name]).toBeUndefined()
    })

    it('is refused rather than resurrected', async () => {
      const id = await foreignRow(true)

      await expect(getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })).rejects.toThrow(DeterministicIdCrossWorkspaceError)

      // Still deleted — a tombstone in another workspace stays one.
      expect(await env.repo.load(id)).toBeNull()
    })

    /** The check runs at three points and the two tests above pin it only
     *  COLLECTIVELY — each enters through the first one, so deleting any single
     *  site leaves them green while another catches the case. The two below
     *  isolate the sites that a plain foreign occupant never reaches. */
    it('is refused even when it is shaped exactly like ours, so nothing needs repair', async () => {
      const id = kernelPageBlockId(WS, FOO_PAGE_NS)
      const snapshot = env.repo.snapshotTypeRegistries()
      await env.repo.tx(async tx => {
        await tx.create({
          id, workspaceId: OTHER_WS, parentId: null, orderKey: 'a0', content: 'Foo',
        })
        await tx.setProperty(id, aliasesProp, ['Foo'])
        await env.repo.addTypeInTx(tx, id, PAGE_TYPE, {}, snapshot)
        await env.repo.addTypeInTx(tx, id, FOO_PAGE_TYPE, {}, snapshot)
      }, {scope: ChangeScope.BlockDefault, allowUnloadedWorkspace: true})

      // A fully-shaped row makes `needsRepair` false, so the repair
      // transaction — and the recheck inside it — is never reached. The
      // pre-repair check is the only thing standing between this call and
      // handing back another workspace's page as ours.
      await expect(getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })).rejects.toThrow(DeterministicIdCrossWorkspaceError)
    })

    it('is refused when it only becomes foreign between the read and the transaction', async () => {
      const id = await foreignRow(false)
      // Sync materialization rewrites every stored column except `id`,
      // `workspace_id` included, so the row read before the transaction can
      // belong to someone else by the time it opens. Simulated by making that
      // read disagree with what is actually on disk.
      const asIfOurs = {...(await env.repo.load(id))!, workspaceId: WS}
      vi.spyOn(env.repo, 'load').mockResolvedValueOnce(asIfOurs)

      await expect(getOrCreateKernelPage(env.repo, WS, {
        namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
      })).rejects.toThrow(DeterministicIdCrossWorkspaceError)

      // The repair never ran: no alias claimed, no type tagged.
      const row = await env.repo.load(id)
      expect(row?.properties[aliasesProp.name]).toBeUndefined()
    })
  })

  it('restores a tombstone whose stored alias bag was squatted while it was dead (issue #378)', async () => {
    // The bag carries an EXTRA alias beyond the canonical `spec.alias` —
    // a collision on `spec.alias` itself is a separate, undecided case
    // (issue #378).
    const page = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
      markerType: FOO_PAGE_TYPE,
    })
    await env.repo.tx(async tx => {
      await tx.setProperty(page.id, aliasesProp, ['Foo', 'stale-extra'])
      await tx.delete(page.id)
    }, {scope: ChangeScope.BlockDefault})

    // A different live block claims the freed stale alias while the
    // kernel page is dead.
    await env.repo.tx(async tx => {
      await tx.create({id: 'squatter', workspaceId: WS, parentId: null, orderKey: 'z0', content: 'Squatter'})
      await tx.setProperty('squatter', aliasesProp, ['stale-extra'])
    }, {scope: ChangeScope.BlockDefault})

    const restored = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS,
      alias: 'Foo',
      markerType: FOO_PAGE_TYPE,
    })

    expect(restored.id).toBe(page.id)
    expect(restored.peek()?.deleted).toBe(false)
    expect(restored.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
    // The restored page reclaims its canonical alias; the stale extra
    // is NOT resurrected — it stays with the squatter.
    expect(restored.peekProperty(aliasesProp)).toEqual(['Foo'])
    expect(env.repo.block('squatter').peekProperty(aliasesProp)).toEqual(['stale-extra'])
  })

  it('stays reachable when a live block already owns its canonical alias (issue #378)', async () => {
    // The reported repro: canonical page deleted, user aliases a different
    // page with the same name, app tries to restore and re-claim. The reclaim
    // trips alias uniqueness, and because the page is minted in that same tx it
    // dies with the rollback — so every retry repeats it and the page is
    // permanently uncreatable. Yielding the contested alias keeps it reachable.
    const page = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
    })
    await env.repo.tx(tx => tx.delete(page.id), {scope: ChangeScope.BlockDefault})
    await env.repo.tx(async tx => {
      await tx.create({id: 'squatter', workspaceId: WS, parentId: null, orderKey: 'z0', content: 'Mine'})
      await tx.setProperty('squatter', aliasesProp, ['Foo'])
    }, {scope: ChangeScope.BlockDefault})

    const again = await getOrCreateKernelPage(env.repo, WS, {
      namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE,
    })

    expect(again.id).toBe(kernelPageBlockId(WS, FOO_PAGE_NS))
    const restored = await env.repo.load(again.id)
    expect(restored).not.toBeNull()
    expect(restored?.deleted).toBe(false)
    // The alias stays with the squatter until the user merges; identity does not.
    expect(again.peekProperty(aliasesProp) ?? []).not.toContain('Foo')
    expect(env.repo.block('squatter').peekProperty(aliasesProp)).toEqual(['Foo'])
    expect(again.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
  })
})

describe('skipUndo (unattended bootstrap)', () => {
  const spec = {namespace: FOO_PAGE_NS, alias: 'Foo', markerType: FOO_PAGE_TYPE}

  /** An edit, undone — so a redo is pending and the undo stack is non-empty,
   *  which is the state an unattended create would damage. */
  const editThenUndo = async (repo: Repo) => {
    await repo.tx(async tx => {
      await tx.create({id: 'note', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'v1'})
    }, {scope: ChangeScope.BlockDefault})
    await repo.tx(async tx => { await tx.update('note', {content: 'v2'}) },
      {scope: ChangeScope.BlockDefault})
    expect(await repo.undo()).toBe(true)
    expect((await repo.load('note'))?.content).toBe('v1')
  }

  it('records nothing and leaves the pending redo branch intact', async () => {
    const {repo} = env
    await editThenUndo(repo)
    const before = repo.undoManager.depths(ChangeScope.BlockDefault)

    await getOrCreateKernelPage(repo, WS, spec, {skipUndo: true})
    expect(await repo.load(kernelPageBlockId(WS, FOO_PAGE_NS))).not.toBeNull()

    expect(repo.undoManager.depths(ChangeScope.BlockDefault)).toEqual(before)
    // Recording clears redo — the half that actually bites.
    expect(await repo.redo()).toBe(true)
    expect((await repo.load('note'))?.content).toBe('v2')
  })

  it('the RESTORE path skips undo too, not just the create', async () => {
    // Restore and create share ONE tx, so this cannot fail the option
    // independently of the case above — what it adds is the branch, and a
    // tripwire if that tx is ever split in two. Which makes the write fence
    // load-bearing: a restore that silently stopped writing would leave the
    // undo assertion true and this test green.
    const {repo} = env
    const id = (await getOrCreateKernelPage(repo, WS, spec, {skipUndo: true})).id
    await repo.tx(async tx => { await tx.delete(id) }, {scope: ChangeScope.BlockDefault})
    repo.undoManager.clear()

    await getOrCreateKernelPage(repo, WS, spec, {skipUndo: true})

    expect((await repo.load(id))?.deleted).toBe(false)
    expect(repo.undoManager.depths(ChangeScope.BlockDefault)).toEqual({undo: 0, redo: 0})
  })

  it('the REPAIR path skips undo too — a live page missing its marker', async () => {
    // The other tx site — nothing else here reaches a live page missing its
    // marker, so this is the only case that can fail for its `skipUndo`.
    const {repo} = env
    await seedPageMissingMarker(repo)
    repo.undoManager.clear()

    const page = await getOrCreateKernelPage(repo, WS, spec, {skipUndo: true})

    // The repair really ran — otherwise this asserts nothing.
    expect(page.peekProperty(typesProp)).toEqual([PAGE_TYPE, FOO_PAGE_TYPE])
    expect(repo.undoManager.depths(ChangeScope.BlockDefault)).toEqual({undo: 0, redo: 0})
  })

  it('the Migrations page passes it — cmd-Z is never right for that page', async () => {
    const {repo} = env
    await editThenUndo(repo)
    const before = repo.undoManager.depths(ChangeScope.BlockDefault)

    await getOrCreateMigrationsPage(repo, WS)

    expect(await repo.load(migrationsPageBlockId(WS))).not.toBeNull()
    expect(repo.undoManager.depths(ChangeScope.BlockDefault)).toEqual(before)
  })

  it('the Recents page passes it — opening Recents is a navigation, not an edit', async () => {
    const {repo} = env
    await editThenUndo(repo)
    const before = repo.undoManager.depths(ChangeScope.BlockDefault)

    // Unlike its siblings this one is reachable from a user GESTURE, so it runs
    // against a live stack rather than only at bootstrap.
    await getOrCreateRecentsPage(repo, WS)

    expect(await repo.load(recentsPageBlockId(WS))).not.toBeNull()
    expect(repo.undoManager.depths(ChangeScope.BlockDefault)).toEqual(before)
    expect(await repo.redo()).toBe(true)
  })
})

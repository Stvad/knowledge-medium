/**
 * User-local state plumbing — per-user "user page", synced user prefs,
 * per-plugin sub-blocks, and per-panel ui-state child tree. Pure
 * (non-React) helpers live here; React hooks that consume them live in
 * `globalState.ts`. Splitting along this fault line keeps module-init
 * import graphs out of `react`/`@/context/repo`, which is what lets
 * `pluginStateExtensions.ts` import these helpers statically without
 * cycling through `repoProvider → staticDataExtensions → plugin/*`.
 *
 * Deterministic ids derived from (workspace, user, ...) keep two
 * offline clients converging on the same row when they later sync.
 */

import {memoize, memoizeAsync} from '@/utils/memoize'
import {resolvedThenable} from '@/utils/resolvedThenable'
import {
  ChangeScope,
  type BlockData,
  type PropertySchema,
  type Tx,
  type TxWriteOpts,
  type TypeContribution,
  type TypeRegistrySnapshot,
  type User,
} from '@/data/api'
import { Block } from './block'
import { derivedBlockId, stateChildBlockId } from './derivedIds'
import type { Repo } from './repo'
import type { BlockContextType } from '@/types'
import {
  aliasesProp,
  getBlockTypes,
  hasBlockType,
  selectionStateProp,
  showPropertiesProp,
  userIdProp,
  type BlockSelectionState,
} from '@/data/properties'
import { UI_STATE_PATH_PART, USER_PREFS_PATH_PART } from '@/data/userPrefs.js'
import { PAGE_TYPE, USER_TYPE } from '@/data/blockTypes.js'
import {applyTypeTagInTx} from '@/data/typeTagger'
import {partitionClaimableAliases, restoreAtLiveParent, restorePropertiesStrippingAliases} from '@/data/targets'

// ──── Deterministic-id namespaces ────

// Per-user "user page" — parent-less alias-bearing block hosting the
// user's prefs + UI-state subtree for a given workspace. This namespace
// intentionally differs from the pre-UserPrefs UI-state namespace whose
// rows predate uniform upload routing and may not exist on the server.
const USER_PAGE_NS = '99b1b4e5-6f58-4fd2-9089-dc3b358dd4df'
// The per-(parent, content) state-child derivation used by the bootstrap
// below (user-prefs, ui-state, panels, panel/main, etc.) now lives in
// `derivedIds.ts` — re-exported here because this is where callers look
// for it, and because the Recents filter derives the same ids without
// being able to import this module.

/** Deterministic id of a user's "user page" block. Exported so display
 *  surfaces can resolve an arbitrary `userId` (e.g. a row's `updatedBy`)
 *  back to its page — and thus its display name — without knowing the
 *  namespace. Two offline clients derive the same id, so a user's page
 *  authored on one device resolves the same on every other. */
export const userPageBlockId = (workspaceId: string, userId: string): string =>
  derivedBlockId({namespace: USER_PAGE_NS, key: `${workspaceId}:${userId}`})

export { stateChildBlockId }

const snapshotIncludingType = (repo: Repo, type: TypeContribution): TypeRegistrySnapshot => {
  const snapshot = repo.snapshotTypeRegistries()
  if (snapshot.types.has(type.id)) return snapshot

  const types = new Map(snapshot.types)
  types.set(type.id, type)
  const propertySchemas = new Map(snapshot.propertySchemas)
  for (const schema of type.properties ?? []) {
    if (!propertySchemas.has(schema.name)) propertySchemas.set(schema.name, schema)
  }
  return {types, propertySchemas}
}

// ──── Helpers ────

export const requireWorkspaceId = (repo: Repo, caller: string): string => {
  const workspaceId = repo.activeWorkspaceId
  if (!workspaceId) {
    throw new Error(`${caller} requires an active workspace; call repo.setActiveWorkspaceId() first`)
  }
  return workspaceId
}

export const requireSchemaScope = <T>(
  schema: PropertySchema<T>,
  scopes: readonly ChangeScope[],
  caller: string,
): PropertySchema<T> => {
  if (!scopes.includes(schema.changeScope)) {
    throw new Error(`${caller} expected a ${scopes.join(' or ')} property ${schema.name}, got ${schema.changeScope}`)
  }
  return schema
}

/** Whether the row still has to be given its type. A row whose `types` list is
 *  malformed is left untagged: the tag write would refuse it, and a state row
 *  must resolve whatever it holds. */
const needsType = (row: BlockData, type: TypeContribution | undefined): type is TypeContribution => {
  if (!type) return false
  try {
    return !getBlockTypes(row).includes(type.id)
  } catch (err) {
    console.warn(`[stateBlocks] state row ${row.id} has a malformed types list; leaving it untagged:`, err)
    return false
  }
}

/** Idempotent state child creation. Returns the Block facade for
 *  the child whose content equals `content` under `parent`. The id
 *  comes from `stateChildBlockId(parentId, content)` so repeat calls hit
 *  the same row deterministically. Restores soft-deleted rows in the
 *  same scope.
 *
 *  Cold-start fast path: skip the writeTransaction when the child is
 *  already live in cache or in SQL — a no-op tx is not free (trigger
 *  overhead), and this runs once per memoized state parent at boot.
 *  The slow path's `tx.get` re-checks under the lock for the (rare)
 *  tombstone case that `repo.load` filters out with its `deleted = 0`
 *  predicate. */
const ensureStateChild = async (
  repo: Repo,
  parent: Block,
  /** Stable internal key for the deterministic child id. Two clients
   *  bootstrapping the same logical state row must pass the same string
   *  here so the rows converge on sync. */
  namespace: string,
  scope: ChangeScope,
  initialProperties: Record<string, unknown> = {},
  /** Human-readable row content (the block's page title / navigation
   *  label). Defaults to `namespace` for state children whose title is
   *  intentionally internal (`ui-state`, `layout-sessions`, …). */
  displayContent: string = namespace,
  type?: TypeContribution,
): Promise<Block> => {
  const parentData = parent.peek() ?? await parent.load()
  if (!parentData) throw new Error(`ensureStateChild: parent ${parent.id} not loaded`)
  const childId = stateChildBlockId(parent.id, namespace)

  const live = await repo.load(childId)
  if (live) {
    if (needsType(live, type)) {
      const typeSnapshot = snapshotIncludingType(repo, type)
      await repo.tx(async tx => {
        const current = await tx.get(childId)
        if (!current || current.deleted || !needsType(current, type)) return
        await repo.addTypeInTx(tx, childId, type.id, {}, typeSnapshot)
      }, {scope, description: `ensureStateChild ${namespace}`})
    }
    return repo.block(childId)
  }

  const typeSnapshot = type ? snapshotIncludingType(repo, type) : undefined
  // Use 'a0' as a starter order key — fine because state children don't
  // compete for ordering with user-authored siblings beyond the bootstrap
  // bucket; if we ever add multiple ordered state children, swap to keyAtEnd.
  const home = {parentId: parent.id, orderKey: 'a0'}
  await repo.tx(async tx => {
    const existing = await tx.get(childId)
    if (existing && !existing.deleted) {
      if (needsType(existing, type)) {
        await repo.addTypeInTx(tx, childId, type.id, {}, typeSnapshot)
      }
      return
    }
    if (existing && existing.deleted) {
      await restoreAtLiveParent(tx, childId, home, {content: displayContent})
      if (needsType(existing, type)) {
        await repo.addTypeInTx(tx, childId, type.id, {}, typeSnapshot)
      }
      return
    }
    await tx.create({
      id: childId,
      workspaceId: parentData.workspaceId,
      ...home,
      content: displayContent,
      properties: initialProperties,
    }, {systemMint: true})
    if (type) {
      await repo.addTypeInTx(tx, childId, type.id, {}, typeSnapshot)
    }
  }, {scope, description: `ensureStateChild ${namespace}`})

  const child = repo.block(childId)
  await child.load()
  return child
}

const ensureUiChild = (
  repo: Repo,
  parent: Block,
  namespace: string,
  /** Optional display title; defaults to `namespace` (the internal key). Lets a
   *  caller key a child by an opaque id but title it legibly. */
  content?: string,
): Promise<Block> =>
  ensureStateChild(repo, parent, namespace, ChangeScope.UiState, {}, content)

const ensureUserPrefsChild = (repo: Repo, parent: Block): Promise<Block> =>
  ensureStateChild(
    repo,
    parent,
    USER_PREFS_PATH_PART,
    ChangeScope.UserPrefs,
    {},
    'Preferences',
  )

// ──── Bootstrap blocks ────

const dedupe = (values: readonly string[]): string[] => [...new Set(values)]

/** Repair legacy identity metadata without rewriting content or claiming
 * aliases owned elsewhere. The preflight avoids a transaction for healthy
 * pages. Nothing the row holds may prevent user-page resolution, so the
 * preflight's strict reads sit inside the `try` with the repair. */
const reconcileUserPage = async (repo: Repo, id: string, userId: string): Promise<void> => {
  const block = repo.block(id)
  const data = block.peek()
  if (!data) return
  try {
    const aliases = block.peekProperty(aliasesProp) ?? []
    const upToDate =
      aliases.includes(userId) &&
      hasBlockType(data, USER_TYPE) &&
      (block.peekProperty(userIdProp) ?? '') === userId
    if (upToDate) return

    const typeSnapshot = repo.snapshotTypeRegistries()
    await repo.tx(async tx => {
      const row = await tx.get(id)
      if (!row || row.deleted) return
      await ensureUserPageInTx(tx, row.workspaceId, {id: userId}, typeSnapshot)
    }, {scope: ChangeScope.UserPrefs, description: 'user-page reconcile'})
  } catch (err) {
    console.warn(`[stateBlocks] could not reconcile user page ${id}:`, err)
  }
}

const USER_PAGE_HOME = {parentId: null, orderKey: 'a0'}

/** Ensure the current user's page inside an existing transaction, including revival. */
export const ensureUserPageInTx = async (
  tx: Tx,
  workspaceId: string,
  user: User,
  snapshot: TypeRegistrySnapshot,
  opts?: TxWriteOpts,
): Promise<string> => {
  const id = userPageBlockId(workspaceId, user.id)
  const existing = await tx.get(id)
  if (existing && existing.workspaceId !== workspaceId) {
    throw new Error('The user page belongs to another workspace.')
  }
  const displayName = user.name ?? user.id
  const aliases = existing ? await tx.getProperty(id, aliasesProp) : [displayName]
  if (existing?.deleted) {
    await restoreAtLiveParent(tx, id, USER_PAGE_HOME, {properties: await restorePropertiesStrippingAliases(tx, id)}, opts)
  } else if (!existing) {
    await tx.create({id, workspaceId, ...USER_PAGE_HOME, content: displayName}, {systemMint: true})
  }
  const claimable = await partitionClaimableAliases(tx, id, dedupe([...aliases, user.id]), workspaceId)
  const row = (await tx.get(id))!
  const aliasSchema = await tx.resolvePropertySchema(id, aliasesProp)
  const userIdSchema = await tx.resolvePropertySchema(id, userIdProp)
  // Identity bootstrap also runs in UserPrefs transactions.
  await tx.update(id, {properties: {
    ...row.properties,
    [aliasSchema.name]: aliasSchema.codec.encode(claimable),
    [userIdSchema.name]: userIdSchema.codec.encode(user.id),
  }}, opts)
  await applyTypeTagInTx(tx, snapshot, {blockId: id, typeId: PAGE_TYPE, writeOpts: opts})
  await applyTypeTagInTx(tx, snapshot, {blockId: id, typeId: USER_TYPE, writeOpts: opts})
  return id
}

/** `row`'s properties without the aliases another live page holds, which would
 *  abort a restore. The alias index claims every string one level down in any
 *  JSON value, and a nested list or object there by its JSON text as SQLite
 *  prints it, which can't be matched here: no nested value is kept, as none is
 *  an alias. The rest stays as stored, but for a `null` bag, which the write
 *  would trip over. */
const withoutTakenAliases = async (tx: Tx, row: BlockData): Promise<BlockData['properties']> => {
  const properties = (row.properties as BlockData['properties'] | null) ?? {}
  const isNested = (value: unknown) => typeof value === 'object' && value !== null
  const stored = properties[aliasesProp.name]
  const held: unknown[] = isNested(stored) ? Object.values(stored as object) : [stored]
  const free = await partitionClaimableAliases(
    tx, row.id, held.filter(value => typeof value === 'string'), row.workspaceId)
  const kept = held.filter(value => typeof value === 'string' ? free.includes(value) : !isNested(value))
  return kept.length === held.length ? properties : {...properties, [aliasesProp.name]: kept}
}

/** Restore a deleted user page whose stored values the repair refused, keeping
 *  them as they are. */
const restoreUserPageAsStored = (
  repo: Repo, id: string, workspaceId: string, refusal: unknown,
): Promise<void> => repo.tx(async tx => {
  const row = await tx.get(id)
  if (row?.workspaceId !== workspaceId) throw refusal
  await restoreAtLiveParent(tx, id, USER_PAGE_HOME, {properties: await withoutTakenAliases(tx, row)})
}, {scope: ChangeScope.UserPrefs, description: 'restore user page'})

/** Per-user "user page" block — created (or restored) on first access.
 *  The aliases match the user's display name *and* opaque id so
 *  alias-based lookup surfaces can target it either way. Memoized per
 *  (repo, workspaceId, userId) — `use()` requires a stable promise per
 *  render.
 *
 *  The fast path uses `repo.load` to skip the tx entirely when the row
 *  is already live in cache or in SQL. Tombstone branch lives INSIDE
 *  the tx because `repo.load` filters `deleted = 0` (so tombstones
 *  always come back as `null`); we have to use `tx.get` to see them. */
export const getUserBlock = memoizeAsync(
  async (repo: Repo, workspaceId: string, user: User): Promise<Block> => {
    const id = userPageBlockId(workspaceId, user.id)
    const live = await repo.load(id)
    if (live) {
      await reconcileUserPage(repo, id, user.id)
      return repo.block(id)
    }

    const typeSnapshot = repo.snapshotTypeRegistries()
    try {
      await repo.tx(async tx => {
        await ensureUserPageInTx(tx, workspaceId, user, typeSnapshot)
      }, {scope: ChangeScope.UserPrefs})
    } catch (err) {
      console.warn(`[stateBlocks] could not repair user page ${id}:`, err)
      await restoreUserPageAsStored(repo, id, workspaceId, err)
    }

    return repo.block(id)
  },
  (repo, workspaceId, user) => instanceKey(repo, workspaceId, user.id),
)

export const getUserPrefsBlock = memoizeAsync(
  async (repo: Repo, workspaceId: string, user: User): Promise<Block> => {
    const userBlock = await getUserBlock(repo, workspaceId, user)
    return ensureUserPrefsChild(repo, userBlock)
  },
  (repo, workspaceId, user) => instanceKey(repo, workspaceId, user.id, '__user_prefs__'),
)

/** Per-plugin preferences sub-block under the root user-prefs block.
 *  Each plugin gets its own child keyed by the type contribution's `id`,
 *  carrying that id as its block type marker. Splitting preferences across
 *  per-plugin rows (rather than packing them all into the root block's
 *  `properties_json`) bounds the blast radius of any single PATCH upload
 *  to one plugin's settings — the row-level UPDATE trigger writes the full
 *  `properties_json` column on any property change, so unrelated plugins'
 *  values are no longer at risk of being clobbered by a peer's edit. */
export const getPluginPrefsBlock = memoizeAsync(
  async (
    repo: Repo,
    workspaceId: string,
    user: User,
    type: TypeContribution,
  ): Promise<Block> => {
    const userPrefsBlock = await getUserPrefsBlock(repo, workspaceId, user)
    return ensureStateChild(
      repo,
      userPrefsBlock,
      type.id,
      ChangeScope.UserPrefs,
      {[showPropertiesProp.name]: showPropertiesProp.codec.encode(true)},
      type.label ?? type.id,
      type,
    )
  },
  (repo, workspaceId, user, type) =>
    instanceKey(repo, workspaceId, user.id, 'plugin-prefs', type.id),
)

/** Deterministic id of a plugin's prefs block — the uuidv5 chain
 *  `getPluginPrefsBlock` resolves to (user page → Preferences → `type.id`),
 *  derived without loading or creating anything, for the reason
 *  `pluginUIStateBlockId` gives. */
export const pluginPrefsBlockId = (workspaceId: string, userId: string, typeId: string): string =>
  pluginPrefsBlockIdUnder(userPageBlockId(workspaceId, userId), typeId)

const pluginPrefsBlockIdUnder = (userPageId: string, typeId: string): string =>
  stateChildBlockId(stateChildBlockId(userPageId, USER_PREFS_PATH_PART), typeId)

/** The user page whose preferences this client's READS resolve against in
 *  `workspaceId`: the page it was pointed at (`RepoOptions.preferencesPage`),
 *  else the acting user's own. Never a write target — `getPluginPrefsBlock`
 *  and the UI-state accessors always resolve the acting user's own page. */
export const preferencesRootId = (repo: Repo, workspaceId: string): string => {
  const page = repo.client.preferencesPage
  return page?.workspaceId === workspaceId ? page.userPageId : userPageBlockId(workspaceId, repo.user.id)
}

/** Resolve a plugin prefs handle without loading or creating the prefs subtree. */
export const pluginPrefsBlockUnder = (repo: Repo, userPageId: string, type: TypeContribution): Block =>
  repo.block(pluginPrefsBlockIdUnder(userPageId, type.id))

/** One plugin preference under the user page `userPageId` (usually
 *  `preferencesRootId`), read without creating the prefs subtree: the stored
 *  value, or the schema's default while there is none. For read paths; a
 *  settings surface that writes uses `getPluginPrefsBlock`. */
export const readPluginPref = async <T>(
  repo: Repo,
  userPageId: string,
  type: TypeContribution,
  schema: PropertySchema<T>,
): Promise<T> => {
  const id = pluginPrefsBlockIdUnder(userPageId, type.id)
  const stored = (await repo.load(id)) ? repo.block(id).peekProperty(schema) : undefined
  return stored ?? schema.defaultValue
}

/** Resolve the UI-state block scoped to the current panel context.
 *  In a panel context (`context.panelId`), returns the panel's own
 *  block — per-panel UI state lives directly on it. Outside a panel,
 *  returns the user-level `ui-state` child of the user page. */
export const getUIStateBlock = memoizeAsync(
  // NOT async: an async dispatcher re-wraps the panel branch's fulfilled
  // thenable in a fresh promise and silently loses the stamp.
  (
    repo: Repo,
    workspaceId: string,
    user: User,
    context: BlockContextType,
  ): Promise<Block> => {
    if (context.panelId) return panelUIStateBlock(repo, context.panelId)
    return rootUIStateBlock(repo, workspaceId, user)
  },
  (repo, workspaceId, user, context) =>
    instanceKey(repo, workspaceId, user.id, context.panelId ?? '__root__'),
)

/** Per-panel ui-state IS the panel row. A cached row answers with an
 *  already-fulfilled thenable so the pane's first `use()` reads it
 *  synchronously (`resolvedThenable`); a fresh promise would suspend the pane
 *  once. A confirmed-missing row (`peek()` null) takes the load path so the
 *  marker is re-verified against SQL, as before. NOT async — see the
 *  dispatcher above. */
const panelUIStateBlock = (repo: Repo, panelId: string): Promise<Block> => {
  const block = repo.block(panelId)
  if (block.peek()) return resolvedThenable(block)
  return repo.load(panelId).then(() => block)
}

const rootUIStateBlock = async (repo: Repo, workspaceId: string, user: User): Promise<Block> => {
  const userBlock = await getUserBlock(repo, workspaceId, user)
  return ensureUiChild(repo, userBlock, UI_STATE_PATH_PART)
}

const LAYOUT_SESSIONS_PATH_PART = 'layout-sessions'

/** Deterministic id of the root ui-state block — same uuidv5 chain
 *  `ensureUiChild(userBlock, UI_STATE_PATH_PART)` resolves to at runtime.
 *  Pure intermediate so `layoutSessionsContainerBlockId` below reads one
 *  step per path segment (user page -> ui-state -> layout-sessions) instead
 *  of nesting both `stateChildBlockId` calls inline. */
const uiStateBlockId = (workspaceId: string, userId: string): string =>
  stateChildBlockId(userPageBlockId(workspaceId, userId), UI_STATE_PATH_PART)

/** Deterministic id of a plugin's ui-state ROOT block — the same uuidv5 chain
 *  `getPluginUIStateBlock` resolves to (user page → ui-state → `type.id`),
 *  derived without loading or CREATING anything.
 *
 *  That distinction is the point. `getPluginUIStateBlock` is an `ensure`: a
 *  reader that used it to find a plugin's stored rows would mint the subtree as
 *  a side effect of discovering it is empty. This lets a read path ask for the
 *  container's children and get nothing back when there are none — which is
 *  also what keeps such a read cheap, since the alternative is scanning every
 *  block in the workspace for the property. */
export const pluginUIStateBlockId = (
  workspaceId: string,
  userId: string,
  typeId: string,
): string => stateChildBlockId(uiStateBlockId(workspaceId, userId), typeId)

/** Deterministic id of the layout-sessions CONTAINER block — the parent
 *  every per-device / per-perspective layout-session block lives under
 *  (user page → ui-state → layout-sessions; `getLayoutSessionBlock`
 *  materializes children of exactly this row). Pure derivation over the
 *  same uuidv5 chain `ensureStateChild` uses, so it needs NO block loaded —
 *  which is what lets a renderer's synchronous `canRender` recognize the
 *  container without an async read. Memoized because canRender runs per
 *  candidate resolution.
 *
 *  Exported (not folded into a private helper) on purpose: an
 *  out-of-core layout-session host — a renderer that claims this exact
 *  container block to keep multiple sessions warm across switches — needs
 *  this id to recognize the container, and re-deriving its own copy of the
 *  uuidv5 chain would silently drift from this one the moment the formula
 *  changes here. Core owning the one true derivation, and exposing it, is
 *  the seam that keeps such an extension honest. */
export const layoutSessionsContainerBlockId = memoize(
  (workspaceId: string, userId: string): string =>
    stateChildBlockId(uiStateBlockId(workspaceId, userId), LAYOUT_SESSIONS_PATH_PART),
  (workspaceId, userId) => `${workspaceId}:${userId}`,
)

/** Deterministic id of the layout-session block for a session KEY — the
 *  `repo.client.activeLayoutSessionId` domain (per-device base id /
 *  perspective key), which is NOT itself a block id. Same pure-derivation
 *  rationale as `layoutSessionsContainerBlockId` above: needs no block
 *  loaded, so an out-of-core session host can map its warm session keys to
 *  block ids synchronously at render — again exported so that mapping is
 *  never re-derived independently of the materializer below.
 *
 *  MUST return exactly the id `getLayoutSessionBlock(rootUiState, key)`
 *  below materializes. Both compose the one formula
 *  (`stateChildBlockId(parentId, namespace)` — `ensureStateChild` keys its
 *  row the same way), so they cannot drift unless the container chain
 *  itself changes; the mapping is pinned against the materializer in
 *  `src/data/test/globalState.test.ts`. */
export const layoutSessionBlockIdForKey = memoize(
  (workspaceId: string, userId: string, sessionKey: string): string =>
    stateChildBlockId(layoutSessionsContainerBlockId(workspaceId, userId), sessionKey),
  (workspaceId, userId, sessionKey) => `${workspaceId}:${userId}:${sessionKey}`,
)

/** Materializes (and returns) the session block for `layoutSessionId` —
 *  the session KEY, not a block id. For the ROOT ui-state block this
 *  resolves to `layoutSessionBlockIdForKey(workspaceId, userId, key)`
 *  (the pure derivation above) — keep the two in lockstep. */
export const getLayoutSessionBlock = memoizeAsync(
  async (uiStateBlock: Block, layoutSessionId: string): Promise<Block> => {
    const layoutSessionsBlock = await ensureUiChild(uiStateBlock.repo, uiStateBlock, LAYOUT_SESSIONS_PATH_PART)
    return ensureUiChild(uiStateBlock.repo, layoutSessionsBlock, layoutSessionId)
  },
  (uiBlock, layoutSessionId) => instanceKey(uiBlock.repo, uiBlock.id, layoutSessionId),
)

/** Per-plugin ui-state sub-block under the root ui-state block. The
 *  mirror of `getPluginPrefsBlock` for persistent UI state — e.g.
 *  "what blocks did the user open recently". Writes flow through
 *  `ChangeScope.UiState`: not undoable, but they upload and sync
 *  across devices like any other write. */
export const getPluginUIStateBlock = memoizeAsync(
  async (
    repo: Repo,
    workspaceId: string,
    user: User,
    type: TypeContribution,
  ): Promise<Block> => {
    const rootUIStateBlock = await getUIStateBlock(repo, workspaceId, user, {})
    return ensureStateChild(
      repo,
      rootUIStateBlock,
      type.id,
      ChangeScope.UiState,
      {},
      type.label ?? type.id,
      type,
    )
  },
  (repo, workspaceId, user, type) =>
    instanceKey(repo, workspaceId, user.id, 'plugin-ui-state', type.id),
)

/** A per-key child under a plugin's ui-state sub-block, so a plugin can
 *  partition its ui-state (e.g. one frozen review session per deck)
 *  instead of overloading a single block and discriminating by hand.
 *  Inherits the parent's `ChangeScope.UiState` (undo-segregated from
 *  document edits). Mirrors `getLayoutSessionBlock`. */
export const getPluginUIStateChild = memoizeAsync(
  async (pluginUIStateBlock: Block, key: string, content?: string): Promise<Block> =>
    ensureUiChild(pluginUIStateBlock.repo, pluginUIStateBlock, key, content),
  // Memo key ignores `content`: the child is identified by `key`, and `content`
  // is a display title set only on first creation (ensureStateChild never
  // rewrites a live row's content), so a later call with a different title still
  // returns the existing block.
  (pluginUIStateBlock, key) =>
    instanceKey(pluginUIStateBlock.repo, pluginUIStateBlock.id, key),
)

// ──── Selection-state helpers (pure operations on a Block) ────

/** Sync selection-state read; doesn't subscribe — for use in
 *  imperative shortcut handlers. Returns the schema default when
 *  nothing's stored. */
export const getSelectionStateSnapshot = (uiStateBlock: Block): BlockSelectionState =>
  uiStateBlock.peekProperty(selectionStateProp) ?? selectionStateProp.defaultValue

/** Whether any block is selected, i.e. multi-select mode is on (sync). */
export const hasBlockSelection = (uiStateBlock: Block): boolean =>
  getSelectionStateSnapshot(uiStateBlock).selectedBlockIds.length > 0

export const resetBlockSelection = async (uiStateBlock: Block): Promise<void> => {
  const current = uiStateBlock.peekProperty(selectionStateProp)
  if (!current?.selectedBlockIds.length && !current?.anchorBlockId) return
  await uiStateBlock.set(selectionStateProp, {selectedBlockIds: [], anchorBlockId: null})
}

// ──── Internal: shorthand for instance-scoped memo keys ────
/** Build a memo key scoped to a Repo instance: the repo's `instanceId`
 *  followed by the caller's discriminating parts, ':'-joined. Every
 *  cache below shares this convention (a stale/unscoped key would hand a
 *  `use()` consumer a promise from a disposed repo), so single-sourcing
 *  it here keeps a new cache from silently picking a colliding or
 *  unscoped key. */
const instanceKey = (repo: Repo, ...parts: (string | number)[]): string =>
  [repo.instanceId, ...parts].join(':')

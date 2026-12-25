import {setTimeout as nextTimerTurn} from 'node:timers/promises'
import {PowerSyncDatabase} from '@powersync/node'
import type {SupabaseClient} from '@supabase/supabase-js'
import {createClientPowerSyncSchema, initializeClientDatabase, type AnalyzeCheck} from '@/data/internals/initializeClientDatabase'
import {dbFilenameForUser} from '@/data/localDbStorage'
import {BlockCache} from '@/data/blockCache'
import {Repo} from '@/data/repo'
import {parseWorkspaceRow, readWorkspaceEncryptionMode, type WorkspaceRow} from '@/data/workspaceSchema'
import {SELECT_LOCAL_WORKSPACE_BY_ID_SQL} from '@/data/workspaces'
import {getWorkspaceKeyStore} from '@/sync/keys/keyStore'
import {createSyncResolver} from '@/sync/keys/resolver'
import {connectWorkspaceSync, createWorkspaceConnector, hasRemoteSyncConfig} from '@/services/powersync'
import {resolveFacetRuntimeSync} from '@/facets/facet'
import {staticDataExtensions} from '@/extensions/staticDataExtensions'
import {LiveRuntimeHandle} from '@/extensions/liveRuntime.js'
import {createAgentRuntimeContext} from '@/plugins/agent-runtime/commands'
import {watchEventsRegistry} from '@/plugins/agent-runtime/watchEvents'
import {openWorkspaceData} from '@/bootstrap/openWorkspaceData'
import {noteColdFirstSync} from '@/data/workspaceFirstSync'
import {untilStopped} from '@/utils/untilStopped'
import type {User} from '@/types'
import {resolveAppVersion} from '../app-version'
import {openDeviceWorkspace, type DeviceAccess} from './access'
import {startReadGate} from './gate'
import {openUploadHold} from './uploadHold'
import {requirePreferencesPage} from './preferencesPage'
import {executeHeadlessCommand} from './commands'
import {connectBridge, type HostBridge} from './bridge'
import type {HeadlessConfig} from './config'
import {prepareHostExtensions} from './extensions'
import {readWorkspaceKey} from './workspaceKey'
import {NO_MEDIA_REMOTE, openHostMedia, supabaseMediaRemote, type HostMediaRemote} from './media'

async function waitForWorkspace(db: PowerSyncDatabase, workspaceId: string, signal: AbortSignal) {
  for await (const result of db.watch(SELECT_LOCAL_WORKSPACE_BY_ID_SQL, [workspaceId], {signal})) {
    const row = result.rows?.item<WorkspaceRow>(0)
    if (row) return row
  }
  signal.throwIfAborted()
  throw new Error('Workspace subscription ended')
}

const untilAbort = (signal: AbortSignal): Promise<void> =>
  signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', () => resolve(), {once: true}))

const effectiveTimeZone = (): string => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (zone !== undefined) return zone
  const offset = -new Date().getTimezoneOffset()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
}

export interface ServeOptions {
  connect?: typeof connectWorkspaceSync
  register?: typeof connectBridge
  releaseStaleQueue?: boolean
  media?: HostMediaRemote
}

/** Owns sync and the Repo. The caller owns the open database. */
export async function serveDatabase(
  db: PowerSyncDatabase, config: HeadlessConfig, user: User, signal: AbortSignal,
  {connect = connectWorkspaceSync, register = connectBridge, releaseStaleQueue = false, media: remote = NO_MEDIA_REMOTE}: ServeOptions = {},
) {
  const {workspaceId} = config
  // Before anything connects: a key that cannot be read fails the boot first.
  const access: DeviceAccess = config.mode === 'e2ee'
    ? {workspaceId, mode: 'e2ee', key: await readWorkspaceKey(config)}
    : {workspaceId, mode: 'plaintext'}
  signal.throwIfAborted()
  await db.waitForReady()
  const baseline = db.currentStatus.lastSyncedAt?.getTime()
  let analyzeCheck!: AnalyzeCheck
  let analyzing: Promise<void> | undefined
  await initializeClientDatabase(db, 'node', {scheduleAnalyzeCheck: check => { analyzeCheck = check }})
  let gate: ReturnType<typeof startReadGate> | undefined
  const hold = await openUploadHold(db, workspaceId, releaseStaleQueue, () => gate?.uploadHoldChanged())
  if (!config.writable && hold.queuedAtBoot) {
    throw new Error('Read-only host found queued writes. Preserve this database for recovery.')
  }
  const resolver = createSyncResolver(() => user.id, getWorkspaceKeyStore(), id => readWorkspaceEncryptionMode(db, id))
  const media = openHostMedia({
    db, stateDir: config.stateDir, userId: user.id, keys: resolver, ...remote,
    writeRefusal: () => gate ? gate.writeRefusal() : 'Starting gate',
  })
  let repo: Repo | undefined
  let bridge: HostBridge | undefined
  let extensions: Awaited<ReturnType<typeof prepareHostExtensions>>
  let releaseBulk: (() => void) | undefined
  try {
    const existing = await db.getOptional<WorkspaceRow>(SELECT_LOCAL_WORKSPACE_BY_ID_SQL, [workspaceId])
    // A cold database can download to discover its mode. Replaying prior writes
    // requires a validated workspace row and pin before installing the uploader.
    if (!existing && hold.queuedAtBoot) throw new Error('Queued writes without a workspace row. Preserve this database for recovery.')
    const connector = config.writable
      ? createWorkspaceConnector(user.id, dbFilenameForUser(user.id), resolver, hold.beforeUploadBatch)
      : undefined
    if (!existing) await connect(db, user.id, connector)
    const row = existing ?? await waitForWorkspace(db, workspaceId, signal)
    signal.throwIfAborted()
    await openDeviceWorkspace(access, user.id, parseWorkspaceRow(row))
    if (existing) await connect(db, user.id, connector)
    const cold = !await db.getOptional('SELECT 1 FROM blocks WHERE workspace_id = ? LIMIT 1', [workspaceId])
    // Before the Repo, whose observer starts draining as it is built.
    if (cold) await noteColdFirstSync(db, workspaceId)
    const preferencesPage = config.preferencesPage ? {workspaceId, userPageId: config.preferencesPage} : undefined
    const active = new Repo({db, user, cache: new BlockCache(), syncObserverDeps: resolver, isReadOnly: true, preferencesPage})
    repo = active
    if (cold) releaseBulk = active.holdBulkSyncLoad(workspaceId)
    active.setActiveWorkspaceId(workspaceId)
    const runtimeContext = {repo: active, workspaceId, safeMode: false}
    const baseRuntime = resolveFacetRuntimeSync(staticDataExtensions, runtimeContext)
    const runtime = new LiveRuntimeHandle(baseRuntime)
    active.setFacetRuntime(baseRuntime)
    extensions = await prepareHostExtensions(config, runtimeContext, staticDataExtensions,
      next => runtime.setCurrent(next), signal)
    signal.throwIfAborted()
    const commit = resolveAppVersion().sha
    const context = createAgentRuntimeContext({
      repo: active, runtime, safeMode: false, media: media.agent,
      hostHealth: async () => ({
        ...await hold.health(),
        mediaUploads: await media.health(),
        extensions: extensions?.health() ?? [],
        commit, timeZone: effectiveTimeZone(), readOnly: active.isReadOnly,
        baselineSyncedAt: baseline ?? null,
        lastSyncedAt: db.currentStatus.lastSyncedAt?.getTime() ?? null,
        closedReason: gate ? gate.reason() : 'Starting gate',
      }),
    })
    bridge = await register(config, user, async command => {
      signal.throwIfAborted()
      return executeHeadlessCommand(command, context, () => gate)
    })
    const transport = bridge.postEvent
    gate = startReadGate(db, active, workspaceId, baseline, async signal => {
      if (preferencesPage) await requirePreferencesPage(active, preferencesPage)
      const namespaces = await openWorkspaceData(active, workspaceId, false, signal)
      await untilStopped(Promise.all(namespaces), signal)
    }, visible => {
      if (visible) {
        // The first open follows the drain, so the statistics describe the
        // downloaded graph and the ANALYZE does not compete with materializing
        // it. Once per process: what later growth owes is paid at the next start.
        analyzing ??= analyzeCheck('first-open')
        releaseBulk?.()
        releaseBulk = undefined
        media.start(active)
        watchEventsRegistry.setTransport(transport)
      } else {
        watchEventsRegistry.disposeAll()
      }
    }, {
      writable: config.writable === true, isUploadHeld: hold.isHeld,
      onWritableAdmissionChanged: open => extensions?.setWritableAdmission(open, async () => {
        await gate?.readReason()
      }),
    })
    await untilAbort(signal)
  } finally {
    try {
      const loadingExtensions = extensions
      extensions = undefined
      try {
        loadingExtensions?.stop()
      } finally {
        await bridge?.close()
      }
    } finally {
      watchEventsRegistry.disposeAll()
      watchEventsRegistry.setTransport(null)
      await gate?.stop()
      await media.stop()
      releaseBulk?.()
      // The caller closes the database next; an ANALYZE must not be cut off.
      await analyzing
      await db.disconnect()
      if (repo) {
        await repo.flushSyncObserver()
        repo.stopSyncObserver()
        repo.setActiveWorkspaceId(null)
        // Node schedules idle work with a zero-delay timer. Let already-armed
        // callbacks enter the pending set before asking the Repo to drain it.
        await nextTimerTurn(0)
        await repo.awaitDeferredWork()
        repo.cancelDelayedProcessors()
      }
    }
  }
}

export async function runHost(
  config: HeadlessConfig, user: User, signal: AbortSignal, supabase: SupabaseClient, releaseStaleQueue = false,
) {
  if (!hasRemoteSyncConfig) throw new Error('Set VITE_POWERSYNC_URL to run the headless host')
  // Mode pins use window.localStorage. Keep document absent so dependencies
  // can distinguish this process from a browser.
  Object.assign(globalThis, {window: globalThis})
  const db = new PowerSyncDatabase({
    schema: createClientPowerSyncSchema(),
    database: {dbLocation: config.stateDir, dbFilename: dbFilenameForUser(user.id), readWorkerCount: 1},
  })
  try {
    await serveDatabase(db, config, user, signal, {releaseStaleQueue, media: supabaseMediaRemote(supabase, user.id)})
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error
  } finally {
    await db.close()
  }
  if (signal.aborted && signal.reason?.name !== 'AbortError') throw signal.reason
}

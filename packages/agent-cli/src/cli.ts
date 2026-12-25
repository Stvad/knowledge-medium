#!/usr/bin/env node
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { cac } from 'cac'
import {
  bridgeLogPath,
  bridgeSecret as resolveBridgeSecret,
  bridgeUrl as resolveBridgeUrl,
  contributorSelectionPath,
  isErrnoException,
  isLocalBridgeUrl,
  loadContributorSelection,
  parseContributorSelection,
  pairingUrl,
  saveContributorSelection,
  tokenStorePath as resolveTokenStorePath,
} from './config.js'
import {
  type Audience,
  createContributorCommandSchema,
  getCommandMeta,
  isReadOnlyAgentCommand,
  type KnownCommand,
  type KnownCommandType,
  moveBlockCommandSchema,
  sqlModeSchema,
  type WhoamiInfo,
  readMediaResultSchema,
  toDisplayJson,
} from './protocol.js'
import {
  createBridgeClient,
  defaultProfileName,
  errorMessage,
  startBridgeInBackground,
  listStoredProfiles as listProfilesInStore,
  MissingTokenError,
  formatTokenContext,
  withProfileHelp,
  loadStoredToken as loadStoredTokenFor,
  normalizeProfileName,
  removeStoredToken as removeStoredTokenFor,
  requestJson,
  sleep,
  writeStoredToken as writeStoredTokenFor,
} from './client.js'
import {
  kernelTypeDeclarationCandidates,
  renderKernelTypesInstallSummary,
} from './kernelDts.js'
import {cliCommandFrom, cliOptionsFor, GRAPH_READ_TOOLS, hasJsonFormat, renderToolResult} from './readTools.js'
import {helpSections} from './cliHelp.js'
import {ADD_MEDIA_MIME_HELP, addMediaMime, readMediaFileBase64} from './mediaFile.js'
import {
  appendPositionOption,
  attributeCommandToWorkspace,
  editArgumentsOption,
  explicitWorkspaceForContributorSelection,
  limitOption,
  markdownText,
  scopeAssertion,
  textArguments,
  toStringArray,
  refuseNumberified,
  stringOption,
  workspaceAssertion,
} from './cliOptions.js'
import {extensionScaffold, slugify, titleize} from './scaffold.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const kernelTypesDir = path.join(here, 'kernel-types')

// Read our own version from package.json at startup so `--version`
// stays in sync without a build-time codegen step. `here` is dist/, so
// the package.json is one level up.
const pkgVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8')) as {version?: string}
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()
const bridgeUrl = resolveBridgeUrl()
const bridgeStartTimeoutMs = 5_000
const tokenStorePath = resolveTokenStorePath()
let selectedProfileName = defaultProfileName
let selectedContributorOverride: string | null | undefined

/** Bridge client bound to the currently selected profile. Created per
 *  call because `--profile` mutates `selectedProfileName` after parse. */
const client = () => createBridgeClient({profile: selectedProfileName})

/** Per-client record returned by GET /health?detail=1 — typed loose
 *  (only the fields we read for the `ping` summary). */
interface BridgeStatusClient {
  id?: string
  lastSeen?: number
  tokenCount?: number
  audience?: Audience | null
  metadata?: {activeWorkspaceId?: unknown, currentUser?: unknown}
}

interface BridgeStatusResponse {
  ok?: boolean
  clients?: BridgeStatusClient[]
}

const canAutoStartBridge = (): boolean =>
  !process.env.AGENT_RUNTIME_URL && isLocalBridgeUrl(bridgeUrl)

const parseJson = (value: string, label: string): unknown => {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error(`${label} must be valid JSON`)
  }
}

// cac coerces a repeated `--actions foo --actions bar` to `['foo', 'bar']`,
// but a single occurrence gives a bare string. Normalize to an array
// so the wire payload is shaped consistently regardless of how the
// user phrased it.
const evalReturnedUndefined = (value: unknown): boolean =>
  value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && (value as {type?: unknown}).type === 'undefined'
  && Object.keys(value as object).length === 1

// Eval handlers commonly run for side effects and don't `return` —
// surface that as a single legible token instead of `{type:
// 'undefined'}`, which is easy to mistake for an error. Same idea
// for the explicit string "undefined" some callers return from
// `repo.db.execute(...)` etc.
const formatEvalOutput = (value: unknown, raw: boolean): string => {
  if (raw) return toDisplayJson(value)
  if (value === undefined || value === null || evalReturnedUndefined(value)) {
    return '<ok: eval completed, no return value (use `return ...` to print one; pass --raw for the wire format)>'
  }
  return toDisplayJson(value)
}

// Accept "<id>" (UUID) or "<label>" — extensions installed via the
// bridge are tagged with their label as an alias, so a single positional
// arg can resolve to either.
const extensionHandle = (handle: string): {id: string} | {label: string} => {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(handle)
  return isUuid ? {id: handle} : {label: handle}
}

selectedProfileName = normalizeProfileName(process.env.AGENT_RUNTIME_PROFILE ?? '')

const assertBundledKernelTypes = async (): Promise<void> => {
  try {
    const stat = await fs.stat(kernelTypesDir)
    if (stat.isDirectory()) return
    throw new Error(`Compiled kernel types path is not a directory: ${kernelTypesDir}`)
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      throw new Error(
        `Compiled kernel type tree is missing at ${kernelTypesDir}. `
        + 'Run the package build before using `kmagent types` from source.',
        {cause: error},
      )
    }
    throw error
  }
}

const countFiles = async (dir: string): Promise<number> => {
  const entries = await fs.readdir(dir, {withFileTypes: true})
  let count = 0
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    count += entry.isDirectory() ? await countFiles(fullPath) : 1
  }
  return count
}

const directoryHasEntries = async (dir: string): Promise<boolean> => {
  try {
    const entries = await fs.readdir(dir)
    return entries.length > 0
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false
    throw error
  }
}

const normalizeTsconfigPath = (value: string): string => {
  const normalized = value.split(path.sep).join('/')
  return normalized === '' ? '.' : normalized
}

const writeKernelTypes = async (
  outDir: string,
  options: {force?: boolean} = {},
): Promise<{fileCount: number, pathsTarget: string}> => {
  await assertBundledKernelTypes()

  const exists = await directoryHasEntries(outDir)
  if (exists) {
    if (!options.force) {
      throw new Error(`Type output directory is not empty: ${outDir}. Pass --force to replace it.`)
    }
    await fs.rm(outDir, {recursive: true, force: true})
  }

  await fs.mkdir(path.dirname(outDir), {recursive: true})
  await fs.cp(kernelTypesDir, outDir, {recursive: true})

  const fileCount = await countFiles(outDir)
  const pathsTarget = normalizeTsconfigPath(path.relative(process.cwd(), path.join(outDir, 'src')))
  return {fileCount, pathsTarget}
}

const readKernelTypeModuleDeclaration = async (moduleSpec: string): Promise<string> => {
  await assertBundledKernelTypes()

  const tried: string[] = []
  for (const candidate of kernelTypeDeclarationCandidates(moduleSpec)) {
    const declarationPath = path.join(kernelTypesDir, candidate)
    tried.push(declarationPath)
    try {
      return await fs.readFile(declarationPath, 'utf8')
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error
    }
  }

  throw new Error(
    `No compiled declaration found for ${moduleSpec}. Tried:\n`
    + tried.map(candidate => `  - ${candidate}`).join('\n'),
  )
}

// Thin delegates binding the store helpers from client.ts to the
// currently selected `--profile`.
const loadStoredToken = (profileName = selectedProfileName) => loadStoredTokenFor(profileName)
const writeStoredToken = (token: string, profileName = selectedProfileName) => writeStoredTokenFor(token, profileName)
const removeStoredToken = (profileName = selectedProfileName) => removeStoredTokenFor(profileName)
const listStoredProfiles = () => listProfilesInStore(selectedProfileName)
const resolveToken = () => client().resolveToken()

const promptForToken = async () => {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  })
  try {
    return (await rl.question('Paste agent token: ')).trim()
  } finally {
    rl.close()
  }
}

const fetchBridgeHealth = () => client().health()

const waitForBridgeReady = async () => {
  const startedAt = Date.now()
  let lastError: unknown = null

  while (Date.now() - startedAt < bridgeStartTimeoutMs) {
    try {
      await fetchBridgeHealth()
      return
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }

  throw new Error(
    `Agent runtime bridge did not become ready at ${bridgeUrl}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  )
}

const ensureBridgeRunning = async () => {
  try {
    await fetchBridgeHealth()
    return
  } catch (error) {
    if (!canAutoStartBridge()) {
      throw error
    }
  }

  await startBridgeInBackground()
  process.stderr.write(`Started agent runtime bridge in the background at ${bridgeUrl}. Logs: ${bridgeLogPath()}\n`)
  await waitForBridgeReady()
}

const bridgeSecretForStatus = async () => {
  const fromEnv = process.env.AGENT_RUNTIME_BRIDGE_SECRET?.trim()
  if (fromEnv) return fromEnv
  if (process.env.AGENT_RUNTIME_URL) return ''
  return resolveBridgeSecret()
}

const readBridgeStatus = async (): Promise<BridgeStatusResponse> => {
  const bridgeSecret = await bridgeSecretForStatus()
  return requestJson<BridgeStatusResponse>(`${bridgeUrl}/health${bridgeSecret ? '?detail=1' : ''}`, {
    headers: bridgeSecret ? {'x-agent-runtime-secret': bridgeSecret} : {},
  })
}

const compactUser = (user: unknown): Record<string, unknown> | null => {
  if (!user || typeof user !== 'object') return null
  const candidate = user as {id?: unknown, name?: unknown}
  const compact: Record<string, unknown> = {}
  if (typeof candidate.id === 'string') compact.id = candidate.id
  if (typeof candidate.name === 'string') compact.name = candidate.name
  return Object.keys(compact).length > 0 ? compact : null
}

const compactBridgeClient = (client: BridgeStatusClient): Record<string, unknown> => {
  const metadata: {activeWorkspaceId?: unknown, currentUser?: unknown} =
    client?.metadata && typeof client.metadata === 'object'
      ? client.metadata
      : {}
  const compact: Record<string, unknown> = {
    id: client.id,
    lastSeen: client.lastSeen,
    tokenCount: client.tokenCount,
  }

  if (client.audience) compact.audience = client.audience
  if (typeof metadata.activeWorkspaceId === 'string') compact.activeWorkspaceId = metadata.activeWorkspaceId
  const currentUser = compactUser(metadata.currentUser)
  if (currentUser) compact.currentUser = currentUser

  return compact
}

const printPing = async () => {
  await ensureBridgeRunning()
  const runtime = await runCommand({type: 'ping'}) as {ok?: unknown} | null
  const status = await readBridgeStatus()
  const bridge: Record<string, unknown> = {ok: Boolean(status?.ok)}

  if (Array.isArray(status?.clients)) {
    bridge.clients = status.clients.map(compactBridgeClient)
  }

  process.stdout.write(`${toDisplayJson({
    ok: runtime?.ok === true && bridge.ok,
    profile: selectedProfileName,
    runtime,
    bridge,
  })}\n`)
}

const whoamiWithToken = (token: string): Promise<WhoamiInfo> =>
  createBridgeClient({token}).whoami()

/** Control evals act on the app tab, not graph content, so they carry no contributor. */
const runControlEval = (code: string): Promise<unknown> =>
  runCommand({type: 'eval', code, contributorId: null})

const reloadAppAndWait = async ({timeoutMs = 30_000} = {}) => {
  const token = await resolveToken()
  if (!token) {
    throw new MissingTokenError(selectedProfileName)
  }

  // Not swallowed, unlike the wait loop below: a whoami that THREW is not a
  // disconnected tab. A stale token 401s right here, and reporting that as "no
  // app tab" names the wrong cause and discards the typed error the top-level
  // handler needs. The loop below keeps its catch because the app really is
  // mid-reload there. NOT unit-pinned — reaching this line needs a live bridge
  // answering 401, which no harness stands up.
  const before = await whoamiWithToken(token)
  if (!before.connected) {
    throw new Error('No app tab is currently connected — nothing to reload. Open the app, then retry.')
  }
  const previousClientId = before.clientId

  // Schedule the reload after a short delay so the eval result reaches
  // the bridge before the JS context is torn down. Otherwise the
  // bridge sees a delivered-but-never-completed command.
  await runControlEval('setTimeout(() => window.location.reload(), 100)')

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(250)
    const info = await whoamiWithToken(token).catch(() => null)
    if (info?.connected && info.clientId !== previousClientId) {
      return info
    }
  }
  throw new Error(`App did not reconnect within ${Math.round(timeoutMs / 1000)}s`)
}

const navigateAppHash = async (hash: string): Promise<unknown> => {
  if (typeof hash !== 'string') {
    throw new Error('navigate requires a hash string')
  }
  const normalized = hash.startsWith('#') ? hash.slice(1) : hash
  // JSON.stringify both escapes and quotes the value safely.
  return runControlEval(`window.location.hash = ${JSON.stringify(normalized)}`)
}

const waitForTokenAudience = async (token: string): Promise<WhoamiInfo> => {
  const startedAt = Date.now()
  let lastError: unknown = null

  while (Date.now() - startedAt < 10_000) {
    try {
      return await whoamiWithToken(token)
    } catch (error) {
      lastError = error
      await sleep(250)
    }
  }

  throw lastError ?? new Error('Timed out waiting for token registration')
}

const printConnectSuccess = (info: WhoamiInfo): void => {
  const audience = info.audience ?? {}
  process.stdout.write(
    `Connected. Token saved at ${tokenStorePath} (profile: ${selectedProfileName})\n` +
    `User: ${audience.userId ?? '?'}\n` +
    `Active workspace: ${audience.workspaceId ?? '?'} (the default; reads take --workspace for any other)\n` +
    `Connected client: ${info.connected ? 'yes' : 'no (will auto-connect when the app reaches the bridge)'}\n`,
  )
}

const connectWithToken = async (
  token: string,
  options: {saveBeforeVerify?: boolean} = {},
): Promise<void> => {
  const saveBeforeVerify = options.saveBeforeVerify ?? true
  if (saveBeforeVerify) await writeStoredToken(token)

  // Direct-token mode preserves the old behavior: save first, then
  // verify when the app is reachable. Interactive pairing verifies
  // first so a mistyped pasted token is not persisted.
  try {
    await ensureBridgeRunning()
    const info = await waitForTokenAudience(token)
    if (!saveBeforeVerify) await writeStoredToken(token)
    printConnectSuccess(info)
  } catch (error) {
    if (!saveBeforeVerify) throw error
    process.stdout.write(
      `Token saved at ${tokenStorePath} (profile: ${selectedProfileName}), but bridge contact failed: ${errorMessage(error)}\n` +
      `Make sure the app tab is open. Run \`kmagent whoami\` to verify.\n`,
    )
  }
}

const describeExistingConnection = async () => {
  const token = await loadStoredToken()
  if (!token) return null

  try {
    await ensureBridgeRunning()
    return {token, info: await whoamiWithToken(token)}
  } catch {
    return {token, info: null}
  }
}

const connectInteractively = async ({force = false} = {}) => {
  if (!force) {
    const existing = await describeExistingConnection()
    if (existing?.info?.connected) {
      const audience = existing.info.audience ?? {}
      process.stdout.write(
        `Profile "${selectedProfileName}" is already paired with a connected app tab.\n` +
        `User: ${audience.userId ?? '?'}\n` +
        `Active workspace: ${audience.workspaceId ?? '?'} (the default; reads take --workspace for any other)\n` +
        `Pass --force to re-pair (revokes nothing on its own — generate a new token in the app first if you want to rotate).\n`,
      )
      return
    }
    if (existing) {
      process.stdout.write(
        `Profile "${selectedProfileName}" has a saved token but no app tab is currently connected.\n` +
        `Open or focus the app tab, or run \`kmagent whoami\` to recheck. Re-pairing anyway…\n\n`,
      )
    }
  }

  await ensureBridgeRunning()
  const url = await pairingUrl(bridgeUrl, {openTokensDialog: true})
  process.stdout.write(
    `Open this URL in the app to pair the agent CLI:\n${url}\n\n` +
    'The app will open the token dialog. Generate a token, copy it, then paste it here.\n',
  )

  const token = await promptForToken()
  if (!token) {
    throw new Error('No token pasted; pairing was not completed.')
  }
  await connectWithToken(token, {saveBeforeVerify: false})
}

const isMutationCommand = (command: KnownCommand): boolean =>
  !isReadOnlyAgentCommand(command)

const commandWorkspaceId = async (command: KnownCommand): Promise<string> => {
  const named = explicitWorkspaceForContributorSelection(command)
  const workspaceId = named
    ? named
    : typeof process.env.AGENT_RUNTIME_WORKSPACE === 'string' && process.env.AGENT_RUNTIME_WORKSPACE.trim()
      ? process.env.AGENT_RUNTIME_WORKSPACE.trim()
      : (await client().whoami()).audience?.workspaceId
  if (!workspaceId) throw new Error('No active workspace is available; open a workspace in the app or set AGENT_RUNTIME_WORKSPACE.')
  return workspaceId
}

const runCommand = async (command: KnownCommand, options?: {timeoutMs?: number}): Promise<unknown> => {
  if (!isMutationCommand(command) || command.contributorId !== undefined) {
    return client().runCommand(command, options)
  }
  if (selectedContributorOverride !== undefined) {
    return client().runCommand({...command, contributorId: selectedContributorOverride}, options)
  }
  const workspaceId = await commandWorkspaceId(command)
  const fromEnvironment = parseContributorSelection(process.env.AGENT_RUNTIME_CONTRIBUTOR_ID)
  const selected = fromEnvironment !== undefined
    ? fromEnvironment
    : await loadContributorSelection(selectedProfileName, workspaceId)
  return client().runCommand(attributeCommandToWorkspace(command, workspaceId, selected), options)
}

/** Helper: connect to the bridge, run a wire-protocol command, and
 *  pretty-print the result as JSON. */
const runAndPrint = async (command: KnownCommand): Promise<void> => {
  await ensureBridgeRunning()
  const value = await runCommand(command)
  process.stdout.write(`${toDisplayJson(value)}\n`)
}

const cli = cac('kmagent')

/** Resolve a cac command's description from the wire-command registry
 *  so the cli.ts surface and the runtime-summary surface share a
 *  single source of truth. The kebab-cased `kmagent` verb (e.g.
 *  `subtree`) sometimes differs from the wire type (`get-subtree`);
 *  callers pass the wire type to be unambiguous. */
const wireDescription = (type: KnownCommandType): string =>
  getCommandMeta(type).description

// The catch-all `--profile <name>` selects which CLI token profile to use;
// defaults to AGENT_RUNTIME_PROFILE, then to "default". Applied from
// `cli.options.profile` after parse rather than inside each action, so the
// value is set before `ensureBridgeRunning`/token lookup runs.
cli.option('--profile, -p <name>', 'Saved CLI token profile to use')
cli.option('--contributor <id|none>', 'Write contributor id, or none')

// ----- Local / bridge-management commands ---------------------------

cli
  .command('connect [token]', 'Pair the agent CLI with the app (or save a token directly)')
  .option('--force', 'Re-pair even if an active connection already exists')
  .action(async (token: string | undefined, options: {force?: boolean}) => {
    const resolved = token?.trim() || process.env.AGENT_RUNTIME_TOKEN?.trim()
    if (resolved) {
      await connectWithToken(resolved)
    } else {
      await connectInteractively({force: Boolean(options.force)})
    }
  })

cli
  .command('disconnect', 'Remove the selected profile token')
  .action(async () => {
    const removed = await removeStoredToken()
    process.stdout.write(
      removed
        ? `Removed profile "${selectedProfileName}" from ${tokenStorePath}\n`
        : `No token profile "${selectedProfileName}" exists in ${tokenStorePath}\n`,
    )
  })

cli
  .command('remove-profile <name>', 'Remove a saved CLI token profile')
  .alias('disconnect-profile')
  .action(async (name: string) => {
    const profileName = normalizeProfileName(name)
    const removed = await removeStoredToken(profileName)
    process.stdout.write(
      removed
        ? `Removed profile "${profileName}" from ${tokenStorePath}\n`
        : `No token profile "${profileName}" exists in ${tokenStorePath}\n`,
    )
  })

cli
  .command('profiles', 'List saved CLI token profiles')
  .action(async () => {
    const profiles = await listStoredProfiles()
    process.stdout.write(`${toDisplayJson({
      tokenStorePath,
      selectedProfile: selectedProfileName,
      profiles,
    })}\n`)
  })

cli
  .command('contributor <action> [value]', 'List, create, or select a workspace contributor')
  .option('--workspace <id>', 'Workspace for list/create/use (defaults to the active one)')
  .option('--kind <kind>', 'For create: human, agent (default), or automation')
  .option('--role <text>', 'For create: optional role description')
  .action(async (action: string, value: unknown, options: {workspace?: unknown; kind?: string; role?: string}) => {
    if (!['list', 'create', 'use'].includes(action)) {
      throw new Error('contributor action must be list, create, or use.')
    }
    if (action === 'list' && value !== undefined) throw new Error('contributor list takes no value.')
    if ((action === 'create' || action === 'use') && typeof value !== 'string') {
      throw new Error(`contributor ${action} requires a text ${action === 'create' ? 'name' : 'id'}.`)
    }
    if (action !== 'create' && (options.kind !== undefined || options.role !== undefined)) {
      throw new Error('--kind and --role are only valid with contributor create.')
    }

    const workspaceOption = workspaceAssertion(options.workspace)
    await ensureBridgeRunning()
    if (action === 'list') {
      const workspaceId = await commandWorkspaceId({type: 'list-contributors', ...workspaceOption})
      const result = await runCommand({type: 'list-contributors', workspaceId})
      process.stdout.write(`${toDisplayJson(result)}\n`)
      return
    }

    if (action === 'create') {
      const name = value as string
      const workspaceId = await commandWorkspaceId({type: 'create-contributor', name, ...workspaceOption})
      const command = createContributorCommandSchema.parse({
        type: 'create-contributor', name, workspaceId,
        ...(options.kind !== undefined ? {kind: options.kind} : {}),
        ...(options.role !== undefined ? {role: options.role} : {}),
      })
      const created = await runCommand(command) as {id?: unknown; workspaceId?: unknown; kind?: unknown}
      if (typeof created?.id !== 'string' || created.id.trim() === '') {
        throw new Error('create-contributor returned no contributor id; selection was not changed.')
      }
      const selectedWorkspaceId = typeof created.workspaceId === 'string' ? created.workspaceId : workspaceId
      const kind = typeof created.kind === 'string' ? created.kind : command.kind ?? 'agent'
      const selected = kind !== 'human'
      if (selected) await saveContributorSelection(selectedProfileName, selectedWorkspaceId, created.id)
      process.stdout.write(`${toDisplayJson({...created, selected, profile: selectedProfileName})}\n`)
      return
    }

    refuseNumberified('contributor id', value)
    const id = value as string
    const workspaceId = await commandWorkspaceId({type: 'list-contributors', ...workspaceOption})
    const contributorId = id === 'none' ? null : id
    if (contributorId !== null) {
      const response = await client().runCommand({type: 'list-contributors', workspaceId}) as {
        contributors?: Array<{id?: unknown; kind?: unknown}>
      }
      const contributor = response.contributors?.find(item => item.id === contributorId)
      if (!contributor) {
        throw new Error(`Contributor "${contributorId}" was not found in workspace ${workspaceId}.`)
      }
      if (contributor.kind === 'human') {
        throw new Error('Human contributors cannot be selected for CLI mutations; choose an agent or automation contributor instead.')
      }
    }
    await saveContributorSelection(selectedProfileName, workspaceId, contributorId)
    process.stdout.write(`${toDisplayJson({profile: selectedProfileName, workspaceId, contributorId, store: contributorSelectionPath(selectedProfileName, workspaceId)})}\n`)
  })

cli
  .command('pair-url', 'Print the current app pairing URL (bridge approval only)')
  // The bare URL approves the bridge endpoint but does not open the token
  // dialog, so on its own it never yields a token to paste back — `connect`
  // is the command that does both. `--tokens` adds the open-tokens param for
  // the case where you want to drive the token step by hand (e.g. opening the
  // URL on another device, or re-generating a token for an already-paired tab).
  .option('--tokens', 'Also open the token dialog in the app (as `connect` does)')
  .action(async (options: {tokens?: boolean}) => {
    await ensureBridgeRunning()
    const url = await pairingUrl(bridgeUrl, {openTokensDialog: Boolean(options.tokens)})
    process.stdout.write(`${url}\n`)
  })

cli
  .command('whoami', 'Show the user the persisted token acts as, and the workspace open in the app tab that serves it')
  .action(async () => {
    await ensureBridgeRunning()
    const token = await resolveToken()
    if (!token) {
      throw new MissingTokenError(selectedProfileName)
    }
    const info = await whoamiWithToken(token)
    process.stdout.write(`${toDisplayJson(info)}\n`)
  })

cli
  .command('ping', wireDescription('ping'))
  .action(async () => {
    await printPing()
  })

cli
  .command('status', 'Show bridge status (clients, commands)')
  .action(async () => {
    await ensureBridgeRunning()
    const status = await readBridgeStatus()
    process.stdout.write(`${toDisplayJson(status)}\n`)
  })

cli
  .command('reload', 'Hard-reload the app tab and wait for it to reconnect')
  .action(async () => {
    await ensureBridgeRunning()
    const info = await reloadAppAndWait()
    process.stdout.write(`${toDisplayJson({ok: true, reconnected: info})}\n`)
  })

cli
  .command('navigate <hash>', 'Set window.location.hash (with or without leading #)')
  .action(async (hash: string) => {
    await ensureBridgeRunning()
    await navigateAppHash(hash)
    process.stdout.write(`${toDisplayJson({
      ok: true,
      hash: hash.startsWith('#') ? hash : `#${hash}`,
    })}\n`)
  })

// ----- Bridge-fronting commands -------------------------------------

cli
  .command('runtime-summary', wireDescription('runtime-summary'))
  .action(async () => {
    await runAndPrint({type: 'runtime-summary'})
  })

cli
  .command('health', wireDescription('health'))
  .action(async () => {
    await runAndPrint({type: 'health'})
  })

cli
  .command('describe-runtime', wireDescription('describe-runtime'))
  .option('--actions <text>', 'Filter actions (repeatable)')
  .option('--facets <text>', 'Filter facets (repeatable)')
  .option('--guide, --guides <id>', 'Show specific guide(s) (repeatable)')
  .option('--modules <text>', 'Filter modules (repeatable)')
  .option('--components <text>', 'Filter components (repeatable)')
  .option('--storage', 'Include storage diagnostics')
  .option('--full', 'Force full output even when --guide is set')
  .action(async (options: Record<string, unknown>) => {
    const actions = toStringArray(options.actions)
    const facets = toStringArray(options.facets)
    const guides = toStringArray(options.guide)
    const modules = toStringArray(options.modules)
    const components = toStringArray(options.components)
    const storage = Boolean(options.storage)
    const fullRequested = Boolean(options.full)

    // Brief by default whenever --guide was the agent's intent and they
    // didn't opt into other heavy sections.
    const heavyFilterPresent
      = actions.length > 0
        || facets.length > 0
        || modules.length > 0
        || components.length > 0
    const briefImplied = guides.length > 0 && !heavyFilterPresent && !fullRequested

    await runAndPrint({
      type: 'describe-runtime',
      ...(actions.length > 0 ? {actions} : {}),
      ...(facets.length > 0 ? {facets} : {}),
      ...(guides.length > 0 ? {guides} : {}),
      ...(modules.length > 0 ? {modules} : {}),
      ...(components.length > 0 ? {components} : {}),
      ...(storage ? {storage: true} : {}),
      ...(briefImplied ? {brief: true} : {}),
    })
  })

cli
  .command('sql <mode> <sql> [paramsJson]', wireDescription('sql'))
  .option(
    '--allow-synced-write',
    'Override the refusal to write to a synced table (blocks/workspaces/workspace_members) via raw SQL — such a write bypasses repo.tx, so it never uploads and skips the kernel derivations. Use deliberately.',
  )
  .action(async (mode: string, sql: string, paramsJson: string | undefined, options: {allowSyncedWrite?: boolean}) => {
    // Parse mode + params through the schemas so an invalid `--mode`
    // or non-array params fails fast with a clear error instead of
    // round-tripping to the bridge for a less specific rejection.
    const parsedMode = sqlModeSchema.safeParse(mode)
    if (!parsedMode.success) {
      throw new Error(`sql mode must be one of: all|get|optional|execute (got "${mode}")`)
    }
    const params = paramsJson ? parseJson(paramsJson, 'paramsJson') : []
    if (!Array.isArray(params)) {
      throw new Error('paramsJson must be a JSON array')
    }
    await runAndPrint({
      type: 'sql',
      mode: parsedMode.data,
      sql,
      params,
      ...(options.allowSyncedWrite ? {allowSyncedWrite: true} : {}),
    })
  })

for (const tool of GRAPH_READ_TOOLS) {
  if (!tool.cli) continue
  const {verb, alias, positional} = tool.cli
  const usage = !positional
    ? verb
    : positional.variadic
      ? `${verb} [...${positional.field}]`
      : positional.optional ? `${verb} [${positional.field}]` : `${verb} <${positional.field}>`
  const command = cli.command(usage, tool.description)
  if (alias) command.alias(alias)
  for (const spec of cliOptionsFor(tool)) command.option(spec.flag, spec.description)
  if (hasJsonFormat(tool)) command.option('--json', 'Print the bounded view as structured JSON')
  if (tool.raw) command.option('--raw', 'Send the stored, unbounded command instead of the agent view (pretty JSON)')
  command.action(async (...args: unknown[]) => {
    const options = args[args.length - 1] as Record<string, unknown>
    const wire = cliCommandFrom(tool, positional ? args[0] : undefined, options)
    await ensureBridgeRunning()
    const value = await runCommand(wire)
    process.stdout.write(`${options.raw ? toDisplayJson(value) : renderToolResult(value)}\n`)
  })
}

cli
  .command('read-media <ref>', wireDescription('read-media'))
  .option('--out <path>', 'File to write the bytes to (required; replaced if it exists)')
  .option('--workspace <id>', 'Workspace to read (default: the one open in the app tab)')
  .action(async (ref: string, options: {out?: unknown, workspace?: unknown}) => {
    const out = options.out === undefined ? '' : stringOption('--out', options.out)
    if (!out) throw new Error('read-media requires --out <path>: the file to write the bytes to.')
    await ensureBridgeRunning()
    const {base64, ...media} = readMediaResultSchema.parse(await runCommand({
      type: 'read-media',
      ref,
      ...workspaceAssertion(options.workspace),
    }))
    await fs.writeFile(out, Buffer.from(base64, 'base64'))
    process.stdout.write(`${toDisplayJson({...media, path: out})}\n`)
  })

cli
  .command('add-media <path>', wireDescription('add-media'))
  .option('--filename <name>', 'The block\'s content (default: the file\'s own name)')
  .option('--mime <type>', ADD_MEDIA_MIME_HELP)
  .option('--workspace <id>', 'Assert the workspace open in the app tab')
  .action(async (file: string, options: {filename?: unknown, mime?: unknown, workspace?: unknown}) => {
    const filename = options.filename !== undefined ? stringOption('--filename', options.filename) : path.basename(file)
    const mime = addMediaMime(filename, options.mime !== undefined ? stringOption('--mime', options.mime) : undefined)
    const encoded = await readMediaFileBase64(file)
    await ensureBridgeRunning()
    await runAndPrint({
      type: 'add-media',
      base64: encoded,
      filename,
      ...(mime !== undefined ? {mime} : {}),
      ...workspaceAssertion(options.workspace),
    })
  })

cli
  .command('create-block <json>', wireDescription('create-block'))
  .action(async (json: string) => {
    const parsed = parseJson(json, 'create-block json') as Record<string, unknown>
    await runAndPrint({type: 'create-block', ...parsed})
  })

cli
  .command('update-block <json>', wireDescription('update-block'))
  .action(async (json: string) => {
    const parsed = parseJson(json, 'update-block json') as Record<string, unknown>
    await runAndPrint({type: 'update-block', ...parsed})
  })

cli
  .command('move-block <json>', wireDescription('move-block'))
  .action(async (json: string) => {
    const parsed = parseJson(json, 'move-block json') as Record<string, unknown>
    await runAndPrint(moveBlockCommandSchema.parse({type: 'move-block', ...parsed}))
  })

cli
  .command('delete-block <id>', wireDescription('delete-block'))
  .action(async (id: string) => {
    await runAndPrint({type: 'delete-block', id})
  })

cli
  .command('restore-block <id>', wireDescription('restore-block'))
  .action(async (id: string) => {
    await runAndPrint({type: 'restore-block', id})
  })

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}


cli
  .command('append-markdown <target> [markdown]', wireDescription('append-markdown'))
  .option('--first', "Insert before the target's existing children (default: after them)")
  .option('--after <id>', 'Insert right after this child of the target')
  .option('--before <id>', 'Insert right before this child of the target')
  .option('--one-block', 'Keep the whole markdown as ONE block instead of splitting it')
  .option('--json', 'The same bounded result, structured, instead of the outline')
  .action(async (
    target: unknown,
    markdown: unknown,
    options: {first?: boolean, after?: unknown, before?: unknown, oneBlock?: boolean, json?: boolean, '--'?: unknown},
  ) => {
    const command: KnownCommand = {
      type: 'append-markdown',
      target: String(target),
      markdown: markdownText(markdown, options['--']) ?? await readStdin(),
      ...appendPositionOption(options),
      ...(options.oneBlock ? {shape: 'block' as const} : {}),
      ...(options.json ? {format: 'json' as const} : {}),
    }
    await ensureBridgeRunning()
    process.stdout.write(`${renderToolResult(await runCommand(command))}\n`)
  })

cli
  .command('edit-block <id> [old] [new]', wireDescription('edit-block'))
  .action(async (id: unknown, old: unknown, replacement: unknown, options: {'--'?: unknown}) => {
    await runAndPrint({type: 'edit-block', id: String(id), ...editArgumentsOption(old, replacement, options['--'])})
  })

cli
  .command('add-comment <json>', wireDescription('add-comment'))
  .action(async (json: string) => {
    const parsed = parseJson(json, 'add-comment json') as Record<string, unknown>
    await runAndPrint({type: 'add-comment', ...parsed} as KnownCommand)
  })

cli
  .command('create-page [...name]', wireDescription('create-page'))
  .option('--date <expr>', "A daily note's date instead of a page name (today, 2026-10-15, next monday)")
  .action(async (name: unknown, options: {date?: unknown, '--'?: unknown}) => {
    const text = textArguments([name], options['--']).join(' ').trim()
    await runAndPrint({
      type: 'create-page',
      ...(text ? {name: text} : {}),
      ...(options.date !== undefined ? {date: String(options.date)} : {}),
    })
  })

cli
  .command('recent-changes', wireDescription('recent-changes'))
  .option('--since <when>', 'Epoch ms or ISO timestamp (default: all history)')
  .option('--limit <n>', 'Max transactions (default 20)')
  .option('--all', "Include the user's own edits, not only agent writes")
  .action(async (options: {since?: unknown, limit?: unknown, all?: boolean}) => {
    await runAndPrint({
      type: 'recent-changes',
      ...(options.since !== undefined ? {since: String(options.since)} : {}),
      ...limitOption(options.limit),
      ...(options.all ? {includeUser: true} : {}),
    })
  })


cli
  .command('pin-imports <file>', 'Pin HTTPS imports. Updates the extension file in place. Review the new URLs and integrity hashes before installing it.')
  .action(async (file: string) => {
    const target = await fs.realpath(file)
    const source = await fs.readFile(target, 'utf8')
    const {pinExtensionImports} = await import('./freezeExtensionImports.js')
    const pinned = await pinExtensionImports(source)
    if (pinned.source === source) return

    const {mode} = await fs.stat(target)
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(temporary, pinned.source, {flag: 'wx', mode})
      await fs.chmod(temporary, mode)
      if (await fs.readFile(target, 'utf8') !== source) {
        throw new Error('Extension source changed while pinning imports. Run pin-imports again on the new revision.')
      }
      await fs.rename(temporary, target)
    } finally {
      await fs.rm(temporary, {force: true})
    }
    for (const statement of pinned.rewrittenImports) console.log(statement)
  })

cli
  .command('install-extension <file> [...label]', wireDescription('install-extension'))
  .option('--verify', 'Verify the extension shape and report what it contributes')
  .option('--description <text>', 'Human-readable description')
  .option('--id <block>', 'Update this extension block; for a label two extensions share')
  .option(
    '--allow-preset-change',
    'Install even though a value preset it registers now builds a different codec '
      + 'under the same id (re-types stored values — read the refusal first). Also '
      + 'installs when a gate this device reads is unavailable, which SKIPS the check '
      + 'rather than passing it — the source is stored but not pinned, so the extension '
      + 'goes on running what it was running',
  )
  .action(async (
    file: string,
    label: string[],
    options: {verify?: boolean, description?: string, id?: string, allowPresetChange?: boolean},
  ) => {
    const source = await fs.readFile(file, 'utf8')
    const {parseExtensionSource, unpinnedExtensionImportUrls} = await import('./extensionImportSyntax.js')
    try {
      if (unpinnedExtensionImportUrls(await parseExtensionSource(source)).length > 0) {
        process.stderr.write('Warning: This extension has unpinned HTTPS imports. Run `kmagent pin-imports <file>` to pin them.\n')
      }
    } catch (error) {
      // Syntax diagnostics are owned by the app's extension compiler.
      if (!(error instanceof SyntaxError)) throw error
    }
    const basename = path.basename(file).replace(/\.[^.]+$/, '')
    const labelText = label.join(' ').trim()
    await runAndPrint({
      type: 'install-extension',
      source,
      label: labelText || basename,
      ...(options.id !== undefined ? {id: String(options.id)} : {}),
      ...(options.verify ? {verify: true} : {}),
      ...(options.allowPresetChange ? {allowPresetChange: true} : {}),
      ...(options.description !== undefined ? {description: options.description} : {}),
    })
  })

cli
  .command('enable-extension <handle>', wireDescription('enable-extension'))
  .option('--hash <sha256>', 'SHA-256 of the source to approve; required for source this device has not approved')
  .action(async (handle: string, options: {hash?: string}) => {
    await runAndPrint({
      type: 'enable-extension',
      ...extensionHandle(handle),
      ...(options.hash !== undefined ? {sourceHash: String(options.hash)} : {}),
    })
  })

cli
  .command('disable-extension <handle>', wireDescription('disable-extension'))
  .action(async (handle: string) => {
    await runAndPrint({type: 'disable-extension', ...extensionHandle(handle)})
  })

cli
  .command('uninstall-extension <handle>', wireDescription('uninstall-extension'))
  .action(async (handle: string) => {
    await runAndPrint({type: 'uninstall-extension', ...extensionHandle(handle)})
  })

cli
  .command('new-extension <name> [dir]', 'Scaffold an extension. Defaults to the directory ./<slug>. Emits a small WORKING extension in the shape the record-grain guide asks for — namespaced types, a ref property instead of an id string, one block per record via createTypedChild, done-ness composed from the built-in todo, a pure read path with a test — plus the `@/…` kernel declarations, so `npm install && npm run check` passes with no checkout of the app. Refuses to overwrite an existing directory.')
  .action(async (name: string, dir: string | undefined) => {
    const slug = slugify(name)
    const title = titleize(slug)
    const target = dir ?? slug
    // Never clobber: a scaffold that silently overwrote a real project
    // would be the worst possible first impression.
    const existing = await fs.stat(target).catch(() => null)
    if (existing) throw new Error(`${target} already exists — pass a different directory`)

    const files = extensionScaffold(name)
    for (const file of files) {
      const full = path.join(target, file.path)
      await fs.mkdir(path.dirname(full), {recursive: true})
      await fs.writeFile(full, file.contents, 'utf8')
    }
    // The `@/…` declarations ship with this CLI. Copying them in is what
    // lets the generated project typecheck standalone — most authors have
    // the CLI and no checkout of the app.
    const types = await writeKernelTypes(path.join(target, 'types'), {force: true})
    process.stdout.write(`${toDisplayJson({
      directory: target,
      name: title,
      files: [...files.map(file => file.path), `types/ (${types.fileCount} declarations)`],
      next: [
        `cd ${target} && npm install && npm run check`,
        `kmagent install-extension "dist/${title}.js"`,
        `kmagent enable-extension "${title}" --hash <sourceHash from the install result>`,
      ],
    })}\n`)
  })

cli
  .command('audit-extension <handle>', wireDescription('audit-extension'))
  .action(async (handle: string) => {
    await runAndPrint({type: 'audit-extension', ...extensionHandle(handle)})
  })

cli
  .command('audit-properties', wireDescription('audit-properties'))
  .option('--workspace <id>', 'Assert the workspace being audited (defaults to the active one; a workspace whose definition registry is not loaded is refused, not reported on)')
  .action(async (options: {workspace?: unknown}) => {
    await runAndPrint({
      type: 'audit-properties',
      ...workspaceAssertion(options.workspace),
    })
  })

// A full properties migration is hundreds of thousands of writes and runs
// for many minutes in a browser. Set one minute under the server's
// inFlightCommandTtlMs rather than equal to it: at an exact match the bridge
// can reap the in-flight command in the same instant this timeout elapses,
// and the next poll would surface "Unknown command" instead of the CLI's own
// clear timeout message.
const runBackfillDefaultWaitSeconds = 3540

/** Same bound, same reason — see the note above `runBackfillDefaultWaitSeconds`. */
const rematerializeDefaultWaitSeconds = runBackfillDefaultWaitSeconds

cli
  .command('run-backfill <backfillId>', wireDescription('run-backfill'))
  .option('--workspace <id>', 'Assert the workspace the pass writes to (defaults to the active one)')
  .option('--wait <seconds>', `How long to wait for the pass to finish (default ${runBackfillDefaultWaitSeconds}). A full properties migration is hundreds of thousands of writes and runs for minutes; the default command timeout would give up while the app is still working, reporting a timeout for a run that is in fact progressing.`, {default: runBackfillDefaultWaitSeconds})
  .action(async (backfillId: string, options: {workspace?: unknown; wait?: string | number}) => {
    await ensureBridgeRunning()
    const value = await runCommand({
      type: 'run-backfill',
      backfillId,
      ...workspaceAssertion(options.workspace),
    }, {timeoutMs: Math.max(1, Number(options.wait) || runBackfillDefaultWaitSeconds) * 1000})
      .catch((cause: unknown) => {
        // Giving up WAITING is not the pass giving up: it keeps running in the
        // app, will record its per-graph completion, and its failure list —
        // the thing an operator needs — is consumed by whichever call collects
        // the result, so after a timeout it exists only in the app console.
        if (!(cause instanceof Error) || !/timed out/i.test(cause.message)) throw cause
        throw new Error(
          `${cause.message}\nThe pass is still running in the app — this only stopped ` +
          'waiting for it. Re-running is safe (it is single-flighted and resumes from ' +
          'whatever is left), but the list of values it could not migrate is in the app ' +
          'console, not here.',
        )
      })
    process.stdout.write(`${toDisplayJson(value)}\n`)
  })

cli
  .command('rejected-uploads', wireDescription('rejected-uploads'))
  .action(async () => {
    await runAndPrint({type: 'rejected-uploads'})
  })

// A requeue resends writes already attributed in their rows, so it carries no contributor.
cli
  .command('retry-rejected-upload <txId>', wireDescription('retry-rejected-upload'))
  .action(async (txId: string) => {
    if (!/^\d+$/.test(txId) || !Number.isSafeInteger(Number(txId))) {
      throw new Error('retry-rejected-upload takes the integer txId that rejected-uploads lists.')
    }
    await runAndPrint({type: 'retry-rejected-upload', txId: Number(txId), contributorId: null})
  })

// A `--scope all` pass re-judges every staged row of the workspace, which on a
// large graph is the same order of work as `run-backfill` — so it takes the
// same wait, and for the same reason: the default command timeout would give up
// while the app is still materializing.
cli
  .command('rematerialize-workspace', wireDescription('rematerialize-workspace'))
  .option('--workspace <id>', 'Assert the workspace being re-materialized (defaults to the active one, which it must be)')
  // No CAC `default` for --scope: the kernel already defaults it, and that is
  // also where the unknown-value refusal lives. Defaulting here too would make
  // one of the two unreachable rather than agreeing with it.
  .option('--scope <scope>', 'unapplied (default) — only the rows the durable refusal counts; all — every staged row of the workspace')
  .option('--wait <seconds>', `How long to wait for the pass to finish (default ${rematerializeDefaultWaitSeconds}).`, {default: rematerializeDefaultWaitSeconds})
  .action(async (options: {workspace?: unknown; scope?: unknown; wait?: string | number}) => {
    const scope = scopeAssertion(options.scope)
    await ensureBridgeRunning()
    const value = await runCommand({
      type: 'rematerialize-workspace',
      ...workspaceAssertion(options.workspace),
      ...scope,
    }, {timeoutMs: Math.max(1, Number(options.wait) || rematerializeDefaultWaitSeconds) * 1000})
      .catch((cause: unknown) => {
        // The sniff is what makes this branch reachable: `client.runCommand`
        // gives up POLLING and never aborts the app-side pass.
        if (!(cause instanceof Error) || !/timed out/i.test(cause.message)) throw cause
        throw new Error(
          `${cause.message}\nThe pass is still running in the app — this only stopped ` +
          'waiting for it, and the windows it has already committed are kept. Re-running ' +
          'is safe: at --scope unapplied it resumes (the rows it finished have dropped out ' +
          'of the set), at --scope all it starts over. Either way a re-run queues BEHIND ' +
          'the pass still running, so prefer waiting for that one to finish.',
        )
      })
    process.stdout.write(`${toDisplayJson(value)}\n`)
  })

cli
  .command('run-action <id> [depsJson]', wireDescription('run-action'))
  .action(async (id: string, depsJson: string | undefined) => {
    const dependencies = depsJson ? parseJson(depsJson, 'depsJson') : {}
    if (typeof dependencies !== 'object' || dependencies === null || Array.isArray(dependencies)) {
      throw new Error('depsJson must be a JSON object')
    }
    await runAndPrint({
      type: 'run-action',
      id,
      dependencies: dependencies as Record<string, unknown>,
    })
  })

cli
  .command('eval [...code]', wireDescription('eval'))
  .option('--raw', 'Print the wire-format response instead of friendly output')
  .option('--file <path>', 'Read the code from a file instead of <code>')
  .option('--data <path>', 'Read JSON from a file and bind it as `data` in the eval scope')
  .option('--data-json <json>', 'Inline JSON to bind as `data` in the eval scope (mutually exclusive with --data)')
  .action(async (
    code: string[],
    options: {raw?: boolean, file?: string, data?: string, dataJson?: string},
  ) => {
    if (options.data !== undefined && options.dataJson !== undefined) {
      throw new Error('Pass either --data <path> or --data-json <json>, not both.')
    }
    const codeText = options.file
      ? await fs.readFile(options.file, 'utf8')
      : code.join(' ')
    const dataValue = options.data !== undefined
      ? parseJson(await fs.readFile(options.data, 'utf8'), `--data ${options.data}`)
      : options.dataJson !== undefined
        ? parseJson(options.dataJson, '--data-json')
        : undefined
    await ensureBridgeRunning()
    const command: KnownCommand = options.data !== undefined || options.dataJson !== undefined
      ? {type: 'eval', code: codeText, data: dataValue}
      : {type: 'eval', code: codeText}
    const value = await runCommand(command)
    process.stdout.write(`${formatEvalOutput(value, Boolean(options.raw))}\n`)
  })

cli
  .command('raw <json>', 'Send a raw JSON command envelope to the bridge')
  .action(async (json: string) => {
    // `raw` is the typed-discrimination escape hatch — the user
    // explicitly wants to send whatever they wrote, including future
    // command types the CLI doesn't know about yet. The cast lets
    // them through; the bridge / kernel still rejects malformed
    // bodies.
    const command = parseJson(json, 'raw json') as KnownCommand
    await runAndPrint(command)
  })

cli
  .command('types [outDir]', 'Write compiled TypeScript declarations for Knowledge Medium @/ modules to a directory.')
  .option('--out-dir <path>', 'Directory to write declarations into')
  .option('--module <spec>', 'Print the compiled declaration for one @/ module instead of writing the tree')
  .option('--force', 'Replace a non-empty output directory')
  .action(async (
    outDirArg: string | undefined,
    options: {outDir?: string, module?: string, force?: boolean},
  ) => {
    if (outDirArg && options.outDir) {
      throw new Error('Pass either [outDir] or --out-dir, not both.')
    }
    if (options.module) {
      if (outDirArg || options.outDir) {
        throw new Error('Pass --module by itself; it prints a single declaration to stdout.')
      }
      process.stdout.write(await readKernelTypeModuleDeclaration(options.module))
      return
    }

    const outDir = path.resolve(options.outDir ?? outDirArg ?? 'agent-extensions/kernel-types')
    const result = await writeKernelTypes(outDir, {force: Boolean(options.force)})
    process.stdout.write(renderKernelTypesInstallSummary({
      outDir,
      fileCount: result.fileCount,
      pathsTarget: result.pathsTarget,
    }))
  })

cli.version(pkgVersion)
cli.help(sections => helpSections(sections, {bin: cli.name, commands: cli.commands, matched: cli.matchedCommand}))

const main = async () => {
  // Two-phase parse so we can resolve `--profile` (a global option)
  // before any matched action reads `selectedProfileName` for token
  // lookup or error messages.
  cli.parse(process.argv, {run: false})
  const profileOption = cli.options.profile
  if (profileOption !== undefined) {
    selectedProfileName = normalizeProfileName(String(profileOption))
  }
  const contributorOption = cli.options.contributor
  if (Object.hasOwn(cli.options, 'contributor')) {
    if (Array.isArray(contributorOption)) throw new Error('--contributor expects one value.')
    selectedContributorOverride = typeof contributorOption === 'string'
      ? parseContributorSelection(contributorOption)
      : undefined
    if (selectedContributorOverride === undefined) {
      throw new Error('Usage: kmagent <command> [--contributor <id|none>]')
    }
  }

  // When --help / -h or --version / -v is set, cac has already
  // printed the appropriate output during parse — we just bail.
  if (cli.options.help || cli.options.version) return

  // No command matched (bare `kmagent` or an unknown verb): show the
  // global help instead of erroring, matching the old behaviour where
  // the hand-written usage was printed.
  if (!cli.matchedCommand) {
    cli.outputHelp()
    return
  }

  await cli.runMatchedCommand()
}

main().catch(async (error: unknown) => {
  process.stderr.write(`${await withProfileHelp(
    error,
    async () => formatTokenContext({
      // Degrades to `null` rather than rejecting: an unreadable store must not
      // take the override and the selection down with it.
      profiles: await listStoredProfiles().catch(() => null),
      tokenStorePath,
      selected: selectedProfileName,
      envTokenOverride: (process.env.AGENT_RUNTIME_TOKEN ?? '').trim() !== '',
    }),
  )}\n`)
  process.exitCode = 1
})

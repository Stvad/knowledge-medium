#!/usr/bin/env node
import http from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  bridgeHost,
  bridgePort,
  bridgeSecret as resolveBridgeSecret,
} from './config.js'
import {
  type Audience,
  type BridgeEventRecord,
  type CommandPayload,
  commandPayloadSchema,
  isReadOnlyAgentCommand,
  namedWorkspaceId,
  registerClientMetadataSchema,
  registerTokenSpecSchema,
  unknownTokenMessage,
  type TokenAudience,
  type TokenScope,
  type RegisterClientMetadata,
  BRIDGE_DEFAULT_MAX_BODY_BYTES,
  TAB_CONNECTED_EVENT_TYPE,
} from './protocol.js'

const port = bridgePort()
const host = bridgeHost()
if ((host === '0.0.0.0' || host === '::') && process.env.AGENT_RUNTIME_ALLOW_NETWORK !== 'true') {
  throw new Error('Refusing to expose agent runtime bridge on the network without AGENT_RUNTIME_ALLOW_NETWORK=true')
}
// Test-only escape hatch: shrinking a TTL lets a test observe expiry
// without a multi-minute sleep. These overrides are unset in every real
// deployment, so production timing is exactly the hardcoded fallback.
const envDurationMsOverride = (name: string, fallback: number): number => {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

const commandTtlMs = envDurationMsOverride('AGENT_RUNTIME_COMMAND_TTL_MS', 10 * 60 * 1000)
/** A `delivered` command is IN FLIGHT, not garbage — the app is still working
 *  on it, and a long operator pass runs for minutes. Reaping it on the same
 *  clock as a finished one deletes the record out from under that pass, so the
 *  CLI's next poll gets `Unknown command` while the app keeps going. Still
 *  bounded, so a tab that dies mid-command cannot leak forever. */
const inFlightCommandTtlMs = envDurationMsOverride('AGENT_RUNTIME_INFLIGHT_COMMAND_TTL_MS', 60 * 60 * 1000)
const clientTtlMs = envDurationMsOverride('AGENT_RUNTIME_CLIENT_TTL_MS', 60_000)
const configuredMaxBodyBytes = Number(process.env.AGENT_RUNTIME_MAX_BODY_BYTES ?? BRIDGE_DEFAULT_MAX_BODY_BYTES)
const maxBodyBytes = Number.isFinite(configuredMaxBodyBytes) && configuredMaxBodyBytes > 0
  ? configuredMaxBodyBytes
  : BRIDGE_DEFAULT_MAX_BODY_BYTES
const bridgeSecret = await resolveBridgeSecret()
const bridgeSecretHeader = 'x-agent-runtime-secret'
// Opt-in, off in production. When set, exposes POST /runtime/test/reset
// (still gated behind the bridge secret) so a test suite can share one
// server process and wipe state between cases instead of respawning per
// test. Inert unless this env var is exactly 'true'.
const testResetEnabled = process.env.AGENT_RUNTIME_TEST_RESET === 'true'
const defaultAllowedOrigins = new Set(['https://stvad.github.io'])
const configuredAllowedOrigins = (process.env.AGENT_RUNTIME_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean)
  .map(origin => {
    try {
      return new URL(origin).origin
    } catch {
      return origin
    }
  })
const allowedOrigins = new Set([...defaultAllowedOrigins, ...configuredAllowedOrigins])
const loopbackOriginPattern = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// Wire shapes come from ./protocol.ts (zod schemas + inferred types).
// What stays here are server-only / internal shapes — records that
// never cross the network.

type ClientId = string
type Token = string
type CommandId = string

interface ClientRecord {
  id: ClientId
  metadata: Record<string, unknown>
  audience: Audience | null
  lastSeen: number
  /** When the tab last had focus, as it reported; null when it never has. */
  focusedAt: number | null
  /** Order of this client's FIRST registration; re-registering keeps it. */
  connectedSeq: number
  tokens: Map<Token, TokenGrant>
}

/** What a tab's registration says about one of the tokens it lists. */
interface TokenGrant {
  userId: string | null
  label: string | null
  scope: TokenScope
}

type CommandStatus = 'pending' | 'delivered' | 'completed' | 'failed'

interface CommandRecord {
  id: CommandId
  targetClientId: ClientId
  payload: CommandPayload & {commandId: CommandId}
  status: CommandStatus
  createdAt: number
  deliveredAt: number | null
  completedAt: number | null
  clientId: ClientId | null
  submitterTokenHash: string
  result: unknown
}

// ----- long-poll waiter plumbing ---------------------------------------
//
// A parked reader holds an open response until delivery, timeout or disconnect.

interface ParkedWaiter {
  response: http.ServerResponse
  timeout?: NodeJS.Timeout
}

const removeWaiter = <K, W>(map: Map<K, Set<W>>, key: K, waiter: W): void => {
  const set = map.get(key)
  if (!set) return
  set.delete(waiter)
  if (set.size === 0) map.delete(key)
}

/** Arm the waiter's expiry (answering via `onTimeout`), clean it up on
 *  request close, and register it under `key`. */
const parkWaiter = <K, W extends ParkedWaiter>(
  map: Map<K, Set<W>>,
  key: K,
  request: http.IncomingMessage,
  waiter: W,
  timeoutMs: number,
  onTimeout: () => void,
): void => {
  const onClose = () => {
    removeWaiter(map, key, waiter)
    clearTimeout(waiter.timeout)
  }
  waiter.timeout = setTimeout(() => {
    request.off('close', onClose)
    removeWaiter(map, key, waiter)
    try {
      onTimeout()
    } catch {
      /* socket closed in the same tick */
    }
  }, timeoutMs)
  request.once('close', onClose)
  let set = map.get(key)
  if (!set) {
    set = new Set<W>()
    map.set(key, set)
  }
  set.add(waiter)
}

/** Cancel every parked waiter and close its response (test reset). */
const drainWaiters = <K, W extends ParkedWaiter>(map: Map<K, Set<W>>): void => {
  for (const set of map.values()) {
    for (const waiter of set) {
      clearTimeout(waiter.timeout)
      try {
        waiter.response.end()
      } catch {
        /* response already closed */
      }
    }
  }
  map.clear()
}

// clientId -> client record
const clients = new Map<ClientId, ClientRecord>()
// commandId -> command record
const commands = new Map<CommandId, CommandRecord>()
// clientId -> [commandId, ...] — per-client FIFO of pending commands
const pendingByClient = new Map<ClientId, CommandId[]>()
// clientId -> Set<ParkedWaiter>
const waitersByClient = new Map<ClientId, Set<ParkedWaiter>>()
const resultWaiters = new Map<CommandId, Set<ParkedWaiter>>()
// token hash -> the user whose tab last listed it, for the unknown-token
// message. Never pruned: it holds one entry per token any tab ever listed.
const tokenUsers = new Map<string, string>()
let nextConnectedSeq = 0
const responseRequests = new WeakMap<http.ServerResponse, http.IncomingMessage>()

const now = () => Date.now()

const normalizeOrigin = (origin: string): string => {
  try {
    return new URL(origin).origin
  } catch {
    return origin
  }
}

const isAllowedOrigin = (origin: string | string[] | undefined): boolean => {
  if (!origin || typeof origin !== 'string') return true
  if (origin === 'null') return false
  const normalized = normalizeOrigin(origin)
  return loopbackOriginPattern.test(normalized) || allowedOrigins.has(normalized)
}

const jsonHeadersFor = (response: http.ServerResponse): Record<string, string> => {
  const request = responseRequests.get(response)
  const headers: Record<string, string> = {'content-type': 'application/json'}
  const origin = request?.headers.origin

  if (typeof origin === 'string' && isAllowedOrigin(origin)) {
    headers['access-control-allow-origin'] = normalizeOrigin(origin)
    headers['access-control-allow-methods'] = 'GET,POST,OPTIONS'
    headers['access-control-allow-headers'] = `authorization,content-type,${bridgeSecretHeader},x-agent-runtime-client-id`
    headers['access-control-max-age'] = '86400'
    headers.vary = 'Origin'
  }

  return headers
}

const sendJson = (response: http.ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, jsonHeadersFor(response))
  response.end(JSON.stringify(body))
}

const sendEmpty = (response: http.ServerResponse, status = 204): void => {
  response.writeHead(status, jsonHeadersFor(response))
  response.end()
}

const readBody = (request: http.IncomingMessage): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let tooLarge = false

    request.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length
      if (totalBytes > maxBodyBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })

    request.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, `Request body exceeds ${maxBodyBytes} bytes`))
        return
      }
      if (!chunks.length) {
        resolve(null)
        return
      }

      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })

    request.on('error', reject)
  })

const extractBearer = (request: http.IncomingMessage): Token | null => {
  const header = request.headers.authorization
  if (!header || typeof header !== 'string') return null
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match ? match[1]!.trim() : null
}

const hashToken = (token: Token): string => createHash('sha256').update(token).digest('hex')

const safeEqual = (a: unknown, b: unknown): boolean => {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const aBuffer = Buffer.from(a)
  const bBuffer = Buffer.from(b)
  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer)
}

const hasBridgeSecret = (request: http.IncomingMessage): boolean => {
  const header = request.headers[bridgeSecretHeader]
  return typeof header === 'string' && safeEqual(header, bridgeSecret)
}

const requireBridgeSecret = (request: http.IncomingMessage, response: http.ServerResponse): boolean => {
  if (hasBridgeSecret(request)) return true
  sendJson(response, 401, {error: 'Missing or invalid bridge secret'})
  return false
}

const tokenScope = (value: unknown): TokenScope =>
  value === 'read-only' ? 'read-only' : 'read-write'

// Read-only-ness of a SQL string is enforced by the STRICT shared guard
// (protocol.ts isReadOnlySql) — the previous local `/^(select|explain)/`
// prefix check let a read-only token run `SELECT powersync_clear(1)`
// (local-data wipe) or smuggle a second statement after a `;`.

const sendCommandStatus = (response: http.ServerResponse, command: CommandRecord): void => {
  sendJson(response, 200, {
    id: command.id,
    status: command.status,
    result: command.result,
    clientId: command.clientId,
    targetClientId: command.targetClientId,
    createdAt: command.createdAt,
    deliveredAt: command.deliveredAt,
    completedAt: command.completedAt,
  })
}

const finishCommand = (command: CommandRecord, status: 'completed' | 'failed', result: unknown): void => {
  command.status = status
  command.completedAt = now()
  command.result = result
  for (const waiter of resultWaiters.get(command.id) ?? []) {
    clearTimeout(waiter.timeout)
    sendCommandStatus(waiter.response, command)
  }
  resultWaiters.delete(command.id)
}

const failCommand = (command: CommandRecord, name: string, message: string): void => {
  finishCommand(command, 'failed', {ok: false, error: {name, message}})
}

const dropClient = (clientId: ClientId): void => {
  clients.delete(clientId)

  // Drop pending queue and fail any waiters; commands targeting this
  // client are marked failed so the agent CLI sees a clean error
  // rather than a hang.
  const pending = pendingByClient.get(clientId)
  if (pending) {
    for (const id of pending) {
      const command = commands.get(id)
      if (command && command.status === 'pending') {
        failCommand(command, 'ClientGone', 'Target client disconnected')
      }
    }
    pendingByClient.delete(clientId)
  }

  const waiters = waitersByClient.get(clientId)
  if (waiters) {
    for (const waiter of waiters) {
      clearTimeout(waiter.timeout)
      try { sendJson(waiter.response, 200, null) } catch { /* socket closed */ }
    }
    waitersByClient.delete(clientId)
  }
}

const clientExpiresAt = (client: ClientRecord) => client.lastSeen + clientTtlMs

// Pending commands expire with their target. Delivered commands have a longer
// lifetime because the app can spend minutes executing one. Terminal retention
// starts at completion so even a long-running command's result can be read.
const commandExpiresAt = (command: CommandRecord): number => {
  if (command.status === 'pending') return clientExpiresAt(clients.get(command.targetClientId)!)
  return command.completedAt === null
    ? command.createdAt + inFlightCommandTtlMs
    : command.completedAt + commandTtlMs
}

const cleanup = () => {
  const time = now()
  for (const [id, command] of commands) {
    if (command.status !== 'pending' && commandExpiresAt(command) <= time) commands.delete(id)
  }
  for (const [id, client] of clients) {
    if (clientExpiresAt(client) <= time) dropClient(id)
  }
}

const takePendingForClient = (clientId: ClientId): CommandRecord | null => {
  const queue = pendingByClient.get(clientId)
  if (!queue) return null
  while (queue.length) {
    const id = queue.shift()!
    const command = commands.get(id)
    if (command?.status === 'pending') return command
  }
  if (queue.length === 0) pendingByClient.delete(clientId)
  return null
}

const tryDeliverToClient = (clientId: ClientId): void => {
  const waiters = waitersByClient.get(clientId)
  if (!waiters || waiters.size === 0) return
  for (const waiter of Array.from(waiters)) {
    const command = takePendingForClient(clientId)
    if (!command) return
    removeWaiter(waitersByClient, clientId, waiter)
    command.status = 'delivered'
    command.deliveredAt = now()
    command.clientId = clientId
    clearTimeout(waiter.timeout)
    sendJson(waiter.response, 200, command.payload)
  }
}

const registerClient = (clientId: ClientId, metadata: RegisterClientMetadata = {}): void => {
  // The outer metadata shape was validated by handleRequest; per-entry
  // token specs are validated individually so a single malformed entry
  // doesn't reject the whole registration.
  const validatedTokens = (metadata.tokens ?? [])
    .map(entry => registerTokenSpecSchema.safeParse(entry))
    .flatMap(result => (result.success ? [result.data] : []))

  const audience: Audience | null = metadata.audience
    ? {
        userId: typeof metadata.audience.userId === 'string' ? metadata.audience.userId : null,
        workspaceId: typeof metadata.audience.workspaceId === 'string' ? metadata.audience.workspaceId : null,
      }
    : null

  // Replaces the client's previous list outright: a token the tab stopped
  // listing is no longer reachable through it.
  const grants = new Map<Token, TokenGrant>()
  for (const entry of validatedTokens) {
    const userId = entry.userId ?? audience?.userId ?? null
    grants.set(entry.token, {userId, label: entry.label ?? null, scope: tokenScope(entry.scope)})
    if (userId) tokenUsers.set(hashToken(entry.token), userId)
  }

  // Nor may it run what that token queued here before it was dropped.
  const listedHashes = new Set(Array.from(grants.keys(), hashToken))
  for (const id of pendingByClient.get(clientId) ?? []) {
    const command = commands.get(id)
    if (command?.status === 'pending' && !listedHashes.has(command.submitterTokenHash)) {
      failCommand(command, 'TokenNotListed', 'The app tab stopped listing the token that queued this command before it ran.')
    }
  }

  // Strip token list from stored metadata so /health doesn't echo
  // secrets back to anyone who can reach the local server.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { tokens: _omit, ...publicMetadata } = metadata

  const isNewTab = !clients.has(clientId)
  clients.set(clientId, {
    id: clientId,
    metadata: publicMetadata,
    audience,
    lastSeen: now(),
    connectedSeq: clients.get(clientId)?.connectedSeq ?? nextConnectedSeq++,
    focusedAt: typeof metadata.focusedAt === 'number' && Number.isFinite(metadata.focusedAt)
      ? metadata.focusedAt
      : null,
    tokens: grants,
  })
  if (isNewTab) {
    for (const token of grants.keys()) appendEvent(hashToken(token), clientId, {type: TAB_CONNECTED_EVENT_TYPE})
  }
}

/** The tab a call with `token` goes to, or null when no connected tab lists
 *  it. Every tab of a user lists every token of that user, so this picks
 *  among them: a call that names a workspace goes to a tab that has it open;
 *  otherwise, and when none does, to the most recently focused tab — the
 *  workspace the user last looked at; ties to the tab that connected last,
 *  which puts a reloaded tab ahead of its predecessor and, unlike lastSeen,
 *  does not move with every poll. A tab that closed keeps winning until the
 *  client TTL drops it (accepted). Which tab serves is routing, not access:
 *  any of them reads every workspace, and each refuses writes outside the
 *  workspace it has open. */
const routeToken = (
  token: Token,
  workspaceId: string | null = null,
): {client: ClientRecord, grant: TokenGrant} | null => {
  const opens = (client: ClientRecord) =>
    workspaceId !== null && client.audience?.workspaceId === workspaceId ? 1 : 0
  const outranks = (a: ClientRecord, b: ClientRecord) =>
    (opens(a) - opens(b) || (a.focusedAt ?? 0) - (b.focusedAt ?? 0) || a.connectedSeq - b.connectedSeq) > 0
  let best: ClientRecord | null = null
  for (const client of clients.values()) {
    if (client.tokens.has(token) && (best === null || outranks(client, best))) best = client
  }
  return best ? {client: best, grant: best.tokens.get(token)!} : null
}

const sendUnknownToken = (response: http.ServerResponse, token: Token): void => {
  const tokenUserId = tokenUsers.get(hashToken(token))
  const connected = Array.from(clients.values())
  sendJson(response, 401, {
    error: unknownTokenMessage({
      connectedTabs: connected.length,
      tokenUser: tokenUserId === undefined
        ? 'unseen'
        : connected.some(client => client.audience?.userId === tokenUserId) ? 'connected' : 'not-connected',
    }),
  })
}

const tokenAudience = ({client, grant}: {client: ClientRecord, grant: TokenGrant}): TokenAudience => ({
  userId: grant.userId,
  workspaceId: client.audience?.workspaceId ?? null,
  label: grant.label,
})

const enqueueCommand = (
  clientId: ClientId,
  payload: CommandPayload,
  submitterTokenHash: string,
): CommandRecord => {
  const id = randomUUID()
  const commandPayload = {
    ...payload,
    commandId: id,
  }

  const command: CommandRecord = {
    id,
    targetClientId: clientId,
    payload: commandPayload,
    status: 'pending',
    createdAt: now(),
    deliveredAt: null,
    completedAt: null,
    clientId: null,
    submitterTokenHash,
    result: null,
  }

  commands.set(id, command)
  let queue = pendingByClient.get(clientId)
  if (!queue) {
    queue = []
    pendingByClient.set(clientId, queue)
  }
  queue.push(id)
  tryDeliverToClient(clientId)
  return command
}

// ----- events channel (tab → consumers) --------------------------------
//
// The reverse of the command queue: the TAB pushes small events (e.g.
// watch-events watcher hits) and token-authenticated consumers (the
// agent-dispatch daemon) long-poll them. Events are hints, not truth —
// consumers re-derive state from the graph on every hint — so a bounded
// buffer with possible gaps is fine; a consumer whose cursor falls off
// the floor just acts once on "something happened".

const eventBufferCap = 512

interface EventBuffer {
  tail: number
  events: BridgeEventRecord[]
}

interface EventWaiter extends ParkedWaiter {
  afterSeq: number
}

// Events are routed by TOKEN, not clientId: a tab's event feeds the stream of
// every token it lists, so a token's consumer hears from each tab that lists
// it, whichever workspace that tab has open, and a reload (a fresh clientId)
// keeps feeding the same stream. Keyed by token rather than user id, which a
// local-only sign-in lets two browser profiles share.

// token hash -> ring buffer / parked long-polls
const eventBuffers = new Map<string, EventBuffer>()
const eventWaitersByToken = new Map<string, Set<EventWaiter>>()

const eventsAfter = (buffer: EventBuffer, afterSeq: number): BridgeEventRecord[] =>
  buffer.events.filter(event => event.seq > afterSeq)

const appendEvent = (key: string, clientId: ClientId, event: Record<string, unknown>): BridgeEventRecord => {
  let buffer = eventBuffers.get(key)
  if (!buffer) {
    buffer = {tail: 0, events: []}
    eventBuffers.set(key, buffer)
  }
  buffer.tail += 1
  const record: BridgeEventRecord = {seq: buffer.tail, receivedAt: now(), clientId, event}
  buffer.events.push(record)
  if (buffer.events.length > eventBufferCap) buffer.events.splice(0, buffer.events.length - eventBufferCap)

  const waiters = eventWaitersByToken.get(key)
  if (waiters) {
    for (const waiter of Array.from(waiters)) {
      const pending = eventsAfter(buffer, waiter.afterSeq)
      if (pending.length === 0) continue
      removeWaiter(eventWaitersByToken, key, waiter)
      clearTimeout(waiter.timeout)
      sendJson(waiter.response, 200, {events: pending, nextSeq: buffer.tail})
    }
  }
  return record
}

/** Long-poll park duration. Clamped, and NaN (`?timeoutMs=abc`) falls
 *  back to the default instead of `setTimeout(…, NaN)` firing instantly
 *  and degenerating the long-poll into a hot poll. */
const parseTimeoutMs = (requestUrl: URL, defaultMs = 25_000): number => {
  const raw = Number(requestUrl.searchParams.get('timeoutMs') ?? defaultMs)
  return Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 60_000) : defaultMs
}

const waitForNextEvents = (
  request: http.IncomingMessage,
  requestUrl: URL,
  response: http.ServerResponse,
  key: string,
): void => {
  const timeoutMs = parseTimeoutMs(requestUrl)
  const buffer = eventBuffers.get(key) ?? {tail: 0, events: []}
  const afterSeqRaw = requestUrl.searchParams.get('afterSeq')

  // No cursor yet: bootstrap — hand back the current tail so the
  // consumer subscribes "from now" without replaying the buffer.
  if (afterSeqRaw === null) {
    sendJson(response, 200, {events: [], nextSeq: buffer.tail})
    return
  }

  const afterSeq = Number(afterSeqRaw)
  if (!Number.isFinite(afterSeq) || afterSeq < 0) {
    sendJson(response, 400, {error: 'afterSeq must be a non-negative number'})
    return
  }

  // A cursor past the tail means the bridge restarted (seq reset): tell
  // the consumer to adopt the fresh cursor and assume it missed events —
  // parking would hang until `afterSeq` events accumulate again.
  if (afterSeq > buffer.tail) {
    sendJson(response, 200, {events: [], nextSeq: buffer.tail, reset: true})
    return
  }

  const pending = eventsAfter(buffer, afterSeq)
  if (pending.length > 0) {
    sendJson(response, 200, {events: pending, nextSeq: buffer.tail})
    return
  }

  const waiter: EventWaiter = {response, afterSeq}
  parkWaiter(eventWaitersByToken, key, request, waiter, timeoutMs, () => {
    const current = eventBuffers.get(key)
    sendJson(response, 200, {events: [], nextSeq: current?.tail ?? buffer.tail})
  })
}

const waitForNextCommand = (
  request: http.IncomingMessage,
  requestUrl: URL,
  response: http.ServerResponse,
): void => {
  const clientId = requestUrl.searchParams.get('clientId') || 'anonymous-client'
  const timeoutMs = parseTimeoutMs(requestUrl)

  // Touch lastSeen so an active long-poll keeps the client alive even
  // between explicit /clients re-registrations.
  const client = clients.get(clientId)
  if (client) client.lastSeen = now()

  const command = takePendingForClient(clientId)
  if (command) {
    command.status = 'delivered'
    command.deliveredAt = now()
    command.clientId = clientId
    sendJson(response, 200, command.payload)
    return
  }

  const waiter: ParkedWaiter = {response}
  parkWaiter(waitersByClient, clientId, request, waiter, timeoutMs, () => {
    sendJson(response, 200, null)
  })
}

const setCommandResult = async (
  id: CommandId,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> => {
  const command = commands.get(id)
  if (!command) {
    sendJson(response, 404, {error: `Unknown command: ${id}`})
    return
  }
  const reportingClientId = request.headers['x-agent-runtime-client-id']
  if (command.clientId && reportingClientId !== command.clientId) {
    sendJson(response, 403, {error: 'Command result client mismatch'})
    return
  }

  // A result post proves the tab is alive — count it toward the client
  // TTL like polls and registers, so a tab busy executing commands
  // (e.g. parked on a saturated slot) isn't dropped as idle.
  if (typeof reportingClientId === 'string') {
    const client = clients.get(reportingClientId)
    if (client) client.lastSeen = now()
  }

  // Read before the status moves: a poll landing while a large result is
  // still arriving would otherwise see a completed command with no result.
  // A second post for one command replaces the first; the app posts once.
  let result: unknown
  try {
    result = await readBody(request)
  } catch (error) {
    failCommand(command, 'ResultUnreadable', `The app's result did not arrive whole: ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
  finishCommand(command, 'completed', result)
  sendJson(response, 200, {ok: true})
}

const readCommandStatus = (
  id: CommandId,
  request: http.IncomingMessage,
  response: http.ServerResponse,
  deadline: number,
): void => {
  const command = commands.get(id)
  if (!command) {
    sendJson(response, 404, {error: `Unknown command: ${id}`})
    return
  }
  if (!hasBridgeSecret(request)) {
    const token = extractBearer(request)
    if (!token || hashToken(token) !== command.submitterTokenHash) {
      sendJson(response, 401, {error: 'Missing or invalid command status credentials'})
      return
    }
  }

  const remainingMs = deadline - performance.now()
  if (remainingMs <= 0 || command.completedAt !== null) {
    sendCommandStatus(response, command)
    return
  }

  // A timer may wake before wall-clock expiry, or the command's expiry may
  // have moved. Recheck both deadlines on wake.
  const timeoutMs = Math.ceil(Math.min(remainingMs, commandExpiresAt(command) - now()))
  parkWaiter(resultWaiters, id, request, {response}, timeoutMs, () => {
    cleanup()
    readCommandStatus(id, request, response, deadline)
  })
}

const getStatus = () => ({
  ok: true,
  clients: Array.from(clients.values()).map(client => ({
    id: client.id,
    lastSeen: client.lastSeen,
    metadata: client.metadata,
    audience: client.audience,
    tokenCount: client.tokens.size,
  })),
  commands: Array.from(commands.values()).map(command => ({
    id: command.id,
    type: command.payload.type,
    status: command.status,
    createdAt: command.createdAt,
    deliveredAt: command.deliveredAt,
    completedAt: command.completedAt,
    targetClientId: command.targetClientId,
    clientId: command.clientId,
  })),
})

// Wipe all in-memory state. Only reachable via the test-only reset route
// (see `testResetEnabled`). Pending long-poll waiters carry a timeout and
// an open response, so cancel + close those before dropping the maps.
const resetState = (): void => {
  drainWaiters(waitersByClient)
  drainWaiters(resultWaiters)
  drainWaiters(eventWaitersByToken)
  clients.clear()
  commands.clear()
  pendingByClient.clear()
  tokenUsers.clear()
  eventBuffers.clear()
}

const handleRequest = async (
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> => {
  responseRequests.set(response, request)

  if (!isAllowedOrigin(request.headers.origin)) {
    sendJson(response, 403, {error: 'Origin not allowed'})
    return
  }

  if (request.method === 'OPTIONS') {
    sendEmpty(response)
    return
  }

  cleanup()

  try {
    // Only path and query are read, so the base is fixed: the Host header is
    // attacker-chosen and an unparseable one must not throw.
    const requestUrl = URL.parse(request.url ?? '/', 'http://bridge.invalid')
    if (!requestUrl) throw new HttpError(400, 'Invalid request path')

    if (testResetEnabled && request.method === 'POST' && requestUrl.pathname === '/runtime/test/reset') {
      if (!requireBridgeSecret(request, response)) return
      resetState()
      sendJson(response, 200, {ok: true})
      return
    }

    if (request.method === 'GET' && requestUrl.pathname === '/health') {
      if (requestUrl.searchParams.get('detail') === '1') {
        if (!requireBridgeSecret(request, response)) return
        sendJson(response, 200, getStatus())
        return
      }
      sendJson(response, 200, {ok: true})
      return
    }

    if (request.method === 'GET' && requestUrl.pathname === '/runtime/whoami') {
      const token = extractBearer(request)
      if (!token) {
        sendJson(response, 401, {error: 'Missing bearer token'})
        return
      }
      const route = routeToken(token)
      if (!route) {
        sendUnknownToken(response, token)
        return
      }
      sendJson(response, 200, {
        clientId: route.client.id,
        audience: tokenAudience(route),
        scope: route.grant.scope,
        connected: true,
        clientLastSeen: route.client.lastSeen,
      })
      return
    }

    if (request.method === 'GET' && requestUrl.pathname === '/runtime/commands/next') {
      if (!requireBridgeSecret(request, response)) return
      waitForNextCommand(request, requestUrl, response)
      return
    }

    // Tab-side event push — authenticated like result posts (bridge
    // secret + registered clientId); routed to the tokens the client lists.
    if (request.method === 'POST' && requestUrl.pathname === '/runtime/events') {
      if (!requireBridgeSecret(request, response)) return
      const clientId = request.headers['x-agent-runtime-client-id']
      if (typeof clientId !== 'string' || !clientId) {
        sendJson(response, 400, {error: 'Missing x-agent-runtime-client-id header'})
        return
      }
      const client = clients.get(clientId)
      if (!client) {
        sendJson(response, 409, {error: 'Client is not registered with the bridge — register before posting events'})
        return
      }
      // Same minimal envelope as commands: a string `type`, everything
      // else passes through to the consumer verbatim.
      const parsed = commandPayloadSchema.safeParse(await readBody(request))
      if (!parsed.success) {
        sendJson(response, 400, {error: 'Event body must include a string type', issues: parsed.error.issues})
        return
      }
      client.lastSeen = now()
      for (const token of client.tokens.keys()) appendEvent(hashToken(token), clientId, parsed.data)
      sendJson(response, 202, {ok: true, streams: client.tokens.size})
      return
    }

    // Consumer-side long-poll — token-authenticated, scoped to the token's
    // own stream, which only tabs listing that token feed.
    if (request.method === 'GET' && requestUrl.pathname === '/runtime/events/next') {
      const token = extractBearer(request)
      if (!token) {
        sendJson(response, 401, {error: 'Missing bearer token'})
        return
      }
      if (!routeToken(token)) {
        sendUnknownToken(response, token)
        return
      }
      waitForNextEvents(request, requestUrl, response, hashToken(token))
      return
    }

    if (request.method === 'POST' && requestUrl.pathname === '/runtime/commands') {
      const token = extractBearer(request)
      if (!token) {
        sendJson(response, 401, {error: 'Missing bearer token. Run `kmagent connect` first and paste the token at its prompt.'})
        return
      }
      if (!routeToken(token)) {
        sendUnknownToken(response, token)
        return
      }

      const parsed = commandPayloadSchema.safeParse(await readBody(request))
      if (!parsed.success) {
        sendJson(response, 400, {
          error: 'Command body must include a string type',
          issues: parsed.error.issues,
        })
        return
      }
      const payload = parsed.data
      // Re-routed after the body read: the tab set can change while it streams.
      const route = routeToken(token, namedWorkspaceId(payload))
      if (!route) {
        sendUnknownToken(response, token)
        return
      }
      if (route.grant.scope === 'read-only' && !isReadOnlyAgentCommand(payload)) {
        sendJson(response, 403, {error: `Token scope read-only does not allow command type: ${payload.type}`})
        return
      }

      const command = enqueueCommand(route.client.id, payload, hashToken(token))
      sendJson(response, 202, {id: command.id, audience: tokenAudience(route)})
      return
    }

    const clientMatch = requestUrl.pathname.match(/^\/runtime\/clients\/([^/]+)$/)
    if (request.method === 'POST' && clientMatch) {
      if (!requireBridgeSecret(request, response)) return
      const parsed = registerClientMetadataSchema.safeParse(await readBody(request) ?? {})
      if (!parsed.success) {
        sendJson(response, 400, {
          error: 'Invalid client metadata',
          issues: parsed.error.issues,
        })
        return
      }
      registerClient(clientMatch[1]!, parsed.data)
      sendJson(response, 200, {ok: true})
      return
    }

    const resultMatch = requestUrl.pathname.match(/^\/runtime\/commands\/([^/]+)\/result$/)
    if (request.method === 'POST' && resultMatch) {
      if (!requireBridgeSecret(request, response)) return
      await setCommandResult(resultMatch[1], request, response)
      return
    }

    const commandMatch = requestUrl.pathname.match(/^\/runtime\/commands\/([^/]+)$/)
    if (request.method === 'GET' && commandMatch) {
      const deadline = performance.now() + parseTimeoutMs(requestUrl, 0)
      readCommandStatus(commandMatch[1], request, response, deadline)
      return
    }

    sendJson(response, 404, {error: 'Not found'})
  } catch (error) {
    sendJson(response, error instanceof HttpError ? error.status : 500, {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

// Opt-in for a spawner that holds a pipe on our stdin and never writes to it
// (tests, the eval runner): however that spawner dies, the OS closes the pipe
// and the bridge exits with it instead of orphaning. A flag, not an env var:
// the real bridge is spawned detached with its spawner's environment.
if (process.argv.includes('--exit-on-stdin-close')) {
  const exit = () => {
    console.log('stdin closed; exiting')
    process.exit(0)
  }
  process.stdin.on('end', exit).on('error', exit).resume()
}

// Defence in depth: no request may take the process down. Covers what the handler's
// own catch cannot, such as its sendJson throwing once headers were already sent.
// Any web page can send requests and nothing rotates the log, so only the error's
// name and code are written: an error object can quote the request.
const server = http.createServer((request, response) => {
  handleRequest(request, response).catch((error: unknown) => {
    const {name, code} = error instanceof Error ? error as NodeJS.ErrnoException : {name: typeof error, code: undefined}
    console.error('Unhandled bridge request error', name, code ?? '')
    if (!response.headersSent) sendJson(response, 500, {error: 'Internal error'})
    else response.destroy()
  })
})

server.listen(port, host, () => {
  console.log(`Agent runtime server listening at http://${host}:${port}`)
  // The pairing URL carries the bridge secret, so it is printed only by the
  // interactive commands, never into this process's log.
  console.log('Pair the app with the URL from `kmagent pair-url`')
})

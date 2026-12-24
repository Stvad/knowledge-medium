import type { ChannelEvent } from './engine.js'
import { CHANNEL_PORT_ENV, CHANNEL_SECRET_HEADER } from './channelSecret.js'

/** Whether the connection was refused, i.e. the listener never saw the
 *  request. fetch reports every network failure as `fetch failed`; the code
 *  is on its cause. */
const connectionRefused = (error: unknown): boolean => {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ECONNREFUSED') return true
    if (cause instanceof AggregateError && cause.errors.some(connectionRefused)) return true
  }
  return false
}

/** POSTs one event to the ambient session's listener. Only a refused
 *  connection is reported as an outage (deferred and re-sent); any other
 *  failure may follow a delivery the session is already working on, so its
 *  message must not read as one. */
export const postToChannel = async ({port, secret, event}: {port: number, secret: string | null, event: ChannelEvent}): Promise<void> => {
  const hint = `is the ambient session running? (claude --dangerously-load-development-channels server:km, ${CHANNEL_PORT_ENV}=${port})`
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: {'content-type': 'application/json', ...(secret ? {[CHANNEL_SECRET_HEADER]: secret} : {})},
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    if (connectionRefused(error)) throw new Error(`channel listener not reachable (connect ECONNREFUSED 127.0.0.1:${port}) — ${hint}`, {cause: error})
    throw new Error('channel delivery outcome unknown: the listener may have received it, so it is not re-sent', {cause: error})
  }
  if (!response.ok) throw new Error(`channel listener replied ${response.status} — ${hint}`)
}

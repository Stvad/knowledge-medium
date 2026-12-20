import http from 'node:http'
import type {AddressInfo} from 'node:net'
import {afterEach, describe, expect, it} from 'vitest'
import {postToChannel} from '../src/channelPost'
import {classifyThrown} from '../src/runFailure'

const servers: http.Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
})

const listen = async (handler: http.RequestListener): Promise<number> => {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

const failureOf = async (port: number) => {
  const error = await postToChannel({port, secret: null, event: {content: 'hi', meta: {}}}).then(() => null, (e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
  return classifyThrown((error as Error).message)
}

describe('postToChannel', () => {
  it('reports a listener that is not up as an outage', async () => {
    const port = await listen(() => {})
    await new Promise(resolve => servers.pop()!.close(resolve))

    expect(await failureOf(port)).toMatchObject({retryable: true})
  })

  it('never reports a connection that broke after the listener took the request as an outage', async () => {
    const port = await listen((request, response) => {
      request.resume()
      request.on('end', () => response.socket?.destroy())
    })

    expect(await failureOf(port)).toMatchObject({retryable: false})
  })

  it('delivers to a listener that accepts', async () => {
    const bodies: string[] = []
    const port = await listen((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => { bodies.push(body); response.end() })
    })

    await postToChannel({port, secret: null, event: {content: 'hi', meta: {watcher: 'w'}}})

    expect(bodies.map(body => JSON.parse(body))).toEqual([{content: 'hi', meta: {watcher: 'w'}}])
  })
})

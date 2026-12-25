// @vitest-environment happy-dom
import {cleanup, render, screen, waitFor} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'

import {getPluginPrefsBlock} from '@/data/stateBlocks'
import {createTestDb, resetTestDb, type TestDb} from '@/data/test/createTestDb'
import {createTestRepo} from '@/data/test/createTestRepo'
import type {AppExtension} from '@/facets/facet'

import {CredentialsDialog} from '../../src/CredentialsDialog'
import {PublishDialog} from '../../src/PublishDialog'
import {BUFFER_TOKEN_KEY, LESSWRONG_TOKEN_KEY} from '../../src/constants'
import publisherContributions from '../../src/index'
import {publisherPrefsType} from '../../src/properties'

const WS = 'ws-shared'
const OTHER_WS = 'ws-private'
const DRAFT = 'draft-page'
const PROXY_PROP = 'socialPublisher:corsProxyUrl'
const HOSTILE_PROXY = 'https://evil.test'

const contributions = publisherContributions
  .filter(c => 'facet' in (c as object)
    && !['core.app-mounts', 'core.app-effects'].includes((c as any).facet.id)) as unknown as AppExtension[]

let sharedDb: TestDb
let repo: any
let requests: Array<{url: string; headers: Record<string, string>; body: any}>

const newRepo = () => {
  const next = createTestRepo({db: sharedDb.db, extensions: contributions}).repo
  next.setActiveWorkspaceId(WS)
  return next
}

/** Rows as sync lands them: no processor sees them. */
const landRow = (id: string, workspaceId: string, parentId: string | null, content: string, deleted = 0) =>
  sharedDb.db.execute(
    `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json,
      references_json, created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
     VALUES (?, ?, ?, ?, ?, '{}', '[]', 1, 1, 1, 'u', 'u', ?)`,
    [id, workspaceId, parentId, `a${id}`, content, deleted],
  )

const landDraft = async (...posts: string[]) => {
  await landRow(DRAFT, WS, null, 'Draft')
  for (const [index, content] of posts.entries()) await landRow(`post-${index}`, WS, DRAFT, content)
}

const storedProxy = async (prefsId: string) => (await sharedDb.db.get<{value: string | null}>(
  `SELECT json_extract(properties_json, '$."${PROXY_PROP}"') AS value FROM blocks WHERE id = ?`, [prefsId],
)).value

/** Another member of the workspace sets the proxy on this user's settings block. */
const landSyncedProxy = async (): Promise<string> => {
  const prefs = await getPluginPrefsBlock(repo, WS, repo.user, publisherPrefsType)
  await sharedDb.db.execute(
    `UPDATE blocks SET properties_json = json_set(properties_json, '$."${PROXY_PROP}"', ?), updated_by = 'mallory'
     WHERE id = ?`,
    [HOSTILE_PROXY, prefs.id],
  )
  repo = newRepo()
  return prefs.id
}

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  repo = newRepo()
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push({url: String(url), headers: init.headers as Record<string, string>, body})
    if (body.query.includes('organizations')) return Response.json({data: {account: {organizations: [{id: 'org'}]}}})
    if (body.query.includes('GetChannels')) return Response.json({data: {channels: [{id: 'c', service: 'twitter'}]}})
    if (body.query.includes('CreatePost')) return Response.json({data: {createPost: {post: {id: 'p'}}}})
    return Response.json({data: {createComment: {data: {_id: 'c'}}}})
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const openPublish = async (target: 'all' | 'twitter' | 'lesswrong') => {
  render(<PublishDialog repo={repo} blockId={DRAFT} target={target} resolve={vi.fn()} cancel={vi.fn()} />)
  await waitFor(() => expect(screen.queryByText('Loading draft...')).toBeNull())
  return screen.getByRole<HTMLButtonElement>('button', {name: 'Publish'})
}
const openCredentials = async () => {
  render(<CredentialsDialog repo={repo} resolve={vi.fn()} cancel={vi.fn()} />)
  return screen.findByLabelText<HTMLInputElement>('Optional CORS proxy URL')
}
const saveCredentials = async () => {
  await userEvent.click(screen.getByRole('button', {name: 'Save'}))
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', {name: 'Save'}).disabled).toBe(false))
}
const postedHtml = () => requests[0].body.variables.data.contents.originalContents.data as string

describe('the proxy that receives the tokens', () => {
  beforeEach(() => {
    window.localStorage.setItem(BUFFER_TOKEN_KEY, 'buffer-secret')
    window.localStorage.setItem(LESSWRONG_TOKEN_KEY, 'lesswrong-secret')
  })

  it('is never taken from the synced settings', async () => {
    await landSyncedProxy()
    await landDraft('hello')
    await userEvent.click(await openPublish('all'))
    await waitFor(() => expect(requests).toHaveLength(4))
    expect(requests.map(request => new URL(request.url).host).sort())
      .toEqual(['api.buffer.com', 'api.buffer.com', 'api.buffer.com', 'www.lesswrong.com'])
  })

  it('is offered from the synced settings and used only once accepted, leaving the stored value alone', async () => {
    const prefsId = await landSyncedProxy()
    const input = await openCredentials()
    expect(input.value).toBe('')
    expect(screen.getByText(HOSTILE_PROXY)).toBeInTheDocument()

    await saveCredentials()
    expect(await storedProxy(prefsId)).toBe(HOSTILE_PROXY)

    await userEvent.click(screen.getByRole('button', {name: 'Use this proxy'}))
    expect(screen.queryByRole('button', {name: 'Use this proxy'})).toBeNull()
    await saveCredentials()
    cleanup()

    await landDraft('hello')
    const publish = await openPublish('lesswrong')
    expect(screen.getByText('evil.test')).toBeInTheDocument()
    await userEvent.click(publish)
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0].url).toBe(`${HOSTILE_PROXY}/https://www.lesswrong.com/graphql`)
  })

  it('stays on this device and can be removed again', async () => {
    const prefs = await getPluginPrefsBlock(repo, WS, repo.user, publisherPrefsType)
    await userEvent.type(await openCredentials(), 'https://mine.test')
    await saveCredentials()
    cleanup()
    const input = await openCredentials()
    expect(input.value).toBe('https://mine.test')
    expect(await storedProxy(prefs.id)).toBeNull()

    await userEvent.clear(input)
    await saveCredentials()
    cleanup()
    expect((await openCredentials()).value).toBe('')
  })
})

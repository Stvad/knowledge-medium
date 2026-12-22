// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acceptCompletion,
  autocompletion,
  CompletionContext,
  completionStatus,
  currentCompletions,
  startCompletion,
} from '@codemirror/autocomplete'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { ChangeScope } from '@/data/api'
import { aliasesProp, typesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { referenceTargetTypes } from '@/editor/referenceTargetTypes'
import { acceptCompletionOnEnterCapture, createMinimalMarkdownConfig } from '@/utils/codemirror'
import { formatIsoDate, formatRoamDate } from '@/utils/dailyPage'
import { buildWikilinkSource } from '../codeMirrorExtensions'
import { MAX_ALIAS_LENGTH } from '../referenceParser'

const WS = 'ws-1'
let db: TestDb
let repo: Repo
let view: EditorView | null = null

beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => {
  await resetTestDb(db.db)
  repo = createTestRepo({db: db.db, user: {id: 'user-1'}}).repo
  repo.setActiveWorkspaceId(WS)
})
afterEach(() => {
  view?.destroy()
  view = null
  repo.setActiveWorkspaceId(null)
})

const createPage = (alias: string, types: string[] = []) =>
  repo.tx(tx => tx.create({
    id: `page-${alias}`, workspaceId: WS, parentId: null, orderKey: `key-${alias}`, content: alias,
    properties: {
      [aliasesProp.name]: aliasesProp.codec.encode([alias]),
      [typesProp.name]: typesProp.codec.encode(types),
    },
  }), {scope: ChangeScope.BlockDefault})

/** `|` in `text` marks the caret. */
const stateAt = (text: string, extensions: Extension = []) => {
  const caret = text.indexOf('|')
  return EditorState.create({
    doc: text.slice(0, caret) + text.slice(caret + 1),
    selection: {anchor: caret},
    extensions,
  })
}

const source = (from: Repo = repo) => buildWikilinkSource({repo: from} as Parameters<typeof buildWikilinkSource>[0])

const labelsFor = async (text: string, extensions: Extension = []) => {
  const state = stateAt(text, extensions)
  const result = await source()(new CompletionContext(state, state.selection.main.from, false))
  return result?.options.map(option => option.label) ?? []
}

const openMenu = async (text: string, extensions: Extension = []) => {
  view = new EditorView({
    parent: document.body,
    state: stateAt(text, [
      autocompletion({defaultKeymap: false, interactionDelay: 0, override: [source()]}),
      extensions,
    ]),
  })
  startCompletion(view)
  await vi.waitFor(() => expect(completionStatus(view!.state)).toBe('active'))
  return view
}

const textWithCaret = ({state}: EditorView) => {
  const doc = state.doc.toString()
  const {head} = state.selection.main
  return `${doc.slice(0, head)}|${doc.slice(head)}`
}

describe('Create page row in [[ completion', () => {
  it('is the only row for a name no page has', async () => {
    expect(await labelsFor('by [[Jane Austen|]]')).toEqual(['Create page “Jane Austen”'])
  })

  it('comes after every match, however weak', async () => {
    await createPage('Jane Austen Novels')
    await createPage('Jane Austin')
    expect(await labelsFor('[[Jane Austen|]]')).toEqual([
      'Jane Austen Novels', 'Jane Austin', 'Create page “Jane Austen”',
    ])
  })

  it('gives way to a page of that name in any case', async () => {
    await createPage('Jane Austen')
    expect(await labelsFor('[[Jane Austen|]]')).toEqual(['Jane Austen'])
    expect(await labelsFor('[[jane austen|]]')).toEqual(['Jane Austen'])
  })

  it('gives way to the daily note a literal date names', async () => {
    const today = new Date()
    const label = formatRoamDate(today)
    expect(await labelsFor(`[[${label}|]]`)).toEqual([label])
    expect(await labelsFor(`[[${formatIsoDate(today)}|]]`)).toEqual([label])
  })

  it.each([
    {why: 'no name yet', text: '[[|]]'},
    {why: 'only spaces', text: '[[  |]]'},
    {why: 'a name over the alias cap', text: `[[${'x'.repeat(MAX_ALIAS_LENGTH + 1)}|]]`},
    {why: 'a name holding a link opener', text: '[[one [[two|]]'},
    {why: 'a name markdown would unescape', text: '[[one\\two|]]'},
    {why: 'a caret inside the name', text: '[[Jane| Austen]]'},
    {why: 'a bracket the link would absorb', text: '[[Book of [x|]]]'},
  ])('is not offered for $why', async ({text}) => {
    expect(await labelsFor(text)).toEqual([])
  })

  it('is not offered inside code, where the text is no link', async () => {
    const markdown = createMinimalMarkdownConfig()
    expect(await labelsFor('run [[ -n x|]]', markdown)).toEqual(['Create page “-n x”'])
    expect(await labelsFor('run `[[ -n x|]]`', markdown)).toEqual([])
  })

  it('is not offered where the property accepts only certain types', async () => {
    await createPage('Jane Austen Novels', ['person'])
    const typed = referenceTargetTypes.of(['person'])
    expect(await labelsFor('[[Jane Austen|]]', typed)).toEqual(['Jane Austen Novels'])
    expect(await labelsFor('[[Nobody|]]', typed)).toEqual([])
  })

  it.each([
    {before: 'by [[Jane Austen|]]', after: 'by [[Jane Austen]]|'},
    {before: 'by [[Jane Austen|]] and more', after: 'by [[Jane Austen]]| and more'},
    {before: 'by [[Jane Austen|', after: 'by [[Jane Austen]]|'},
    {before: 'by [[ Jane Austen |]]', after: 'by [[Jane Austen]]|'},
  ])('accepting it in $before finishes the link and creates nothing itself', async ({before, after}) => {
    const view = await openMenu(before)
    const tx = vi.spyOn(repo, 'tx')
    expect(acceptCompletion(view)).toBe(true)
    expect(textWithCaret(view)).toBe(after)
    expect(tx).not.toHaveBeenCalled()
  })

  it('is taken by the iOS Enter handler, which keeps the key from splitting the block', async () => {
    const view = await openMenu('by [[Jane Austen|]]', acceptCompletionOnEnterCapture)
    const reachedDocument = vi.fn()
    document.addEventListener('keydown', reachedDocument)
    try {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', keyCode: 13, bubbles: true, cancelable: true}))
    } finally {
      document.removeEventListener('keydown', reachedDocument)
    }
    expect(textWithCaret(view)).toBe('by [[Jane Austen]]|')
    expect(reachedDocument).not.toHaveBeenCalled()
  })

  it('waits for the search, so an early Enter cannot pick it over a match', async () => {
    await createPage('Jane Austen Novels')
    let release = () => {}
    const searching = new Promise<void>(resolve => { release = resolve })
    const search = vi.fn((args: Parameters<Repo['query']['aliasMatchesFuzzy']>[0]) => ({
      load: () => searching.then(() => repo.query.aliasMatchesFuzzy(args).load()),
    }))
    const query = new Proxy(repo.query, {
      get: (target, key) => key === 'aliasMatchesFuzzy' ? search : Reflect.get(target, key),
    })
    const slowRepo = new Proxy(repo, {
      get: (target, key) => key === 'query' ? query : Reflect.get(target, key, target),
    })
    view = new EditorView({
      parent: document.body,
      state: stateAt('[[Jane Austen|]]', autocompletion({interactionDelay: 0, override: [source(slowRepo)]})),
    })
    startCompletion(view)
    await vi.waitFor(() => expect(search).toHaveBeenCalled())
    expect(currentCompletions(view.state)).toEqual([])
    expect(acceptCompletion(view)).toBe(false)

    release()
    await vi.waitFor(() => expect(completionStatus(view!.state)).toBe('active'))
    acceptCompletion(view)
    expect(textWithCaret(view)).toBe('[[Jane Austen Novels]]|')
  })
})

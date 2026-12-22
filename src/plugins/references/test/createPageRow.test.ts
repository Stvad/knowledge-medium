// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acceptCompletion,
  autocompletion,
  CompletionContext,
  completionStatus,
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
import { createMinimalMarkdownConfig } from '@/utils/codemirror'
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

const source = () => buildWikilinkSource({repo} as Parameters<typeof buildWikilinkSource>[0])

const labelsFor = async (text: string, extensions: Extension = []) => {
  const state = stateAt(text, extensions)
  const result = await source()(new CompletionContext(state, state.selection.main.from, false))
  return result?.options.map(option => option.label) ?? []
}

const openMenu = async (text: string) => {
  view = new EditorView({
    parent: document.body,
    state: stateAt(text, autocompletion({defaultKeymap: false, interactionDelay: 0, override: [source()]})),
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

  it('names only the innermost link', async () => {
    expect(await labelsFor('[[one [[two|]]')).toEqual(['Create page “two”'])
  })

  it('is offered for a full name with parentheses', async () => {
    expect(await labelsFor('[[Mercury (planet)|]]')).toEqual(['Create page “Mercury (planet)”'])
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

  it('gives way to a page of that name the search misses', async () => {
    await createPage('Émile')
    await createPage('Émile Zola')
    expect(await labelsFor('[[Émile|]]')).toEqual(['Émile'])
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
    {why: 'a name markdown would unescape', text: '[[one\\two|]]'},
    {why: 'a caret inside the name', text: '[[Jane| Austen]]'},
    {why: 'a parenthesis still to come', text: '[[Mercury (plan|)]]'},
    {why: 'an opener with no closer', text: 'see [[ and then some prose|'},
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
    {before: 'by [[ Jane Austen |]]', after: 'by [[Jane Austen]]|'},
  ])('accepting it in $before finishes the link and creates nothing itself', async ({before, after}) => {
    const view = await openMenu(before)
    const tx = vi.spyOn(repo, 'tx')
    expect(acceptCompletion(view)).toBe(true)
    expect(textWithCaret(view)).toBe(after)
    expect(tx).not.toHaveBeenCalled()
  })

  it('leaves Enter to the best match', async () => {
    await createPage('Jane Austen Novels')
    const view = await openMenu('[[Jane Austen|]]')
    expect(acceptCompletion(view)).toBe(true)
    expect(textWithCaret(view)).toBe('[[Jane Austen Novels]]|')
  })
})

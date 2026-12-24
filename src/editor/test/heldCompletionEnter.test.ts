// @vitest-environment jsdom
// A focused CodeMirror needs selectionchange after its DOM update; happy-dom
// dispatches it synchronously from Selection.collapse.
import { completionStatus, currentCompletions, startCompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editorAutocompleteExtension } from '@/editor/autocomplete'
import { codeMirrorExtensionsFacet, type CodeMirrorExtensionContext } from '@/editor/codeMirrorExtensions'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { acceptCompletionOnEnterCapture } from '@/utils/codemirror'

/** Longer than the typing delay and `interactionDelay` together. */
const LONG_ENOUGH_MS = 500

interface Search {
  query: string
  finds: (...rows: string[]) => void
  fails: () => void
}

let view: EditorView
let searches: Search[]
let reachedWindow: string[]
let reachedCodeMirror: string[]
const onWindowKey = (event: KeyboardEvent) => { reachedWindow.push(event.key) }

/** One source for every trigger, as slow as the test wants. */
const source = ({state, pos}: CompletionContext) => new Promise<CompletionResult | null>((resolve, reject) => {
  const query = /(?:\[\[|\(\(|#|)([^[(#]*)$/.exec(state.sliceDoc(0, pos))![1]
  searches.push({
    query,
    finds: (...rows) => resolve(rows.length === 0 ? null : {
      from: pos - query.length, filter: false, options: rows.map(label => ({label})),
    }),
    fails: () => reject(new Error('search failed')),
  })
})

/** The editor's own completion setup, as every block editor gets it. */
const installed = resolveFacetRuntimeSync([editorAutocompleteExtension])
  .read(codeMirrorExtensionsFacet)({} as CodeMirrorExtensionContext)

/** `|` marks the caret. */
const open = (text: string, extensions: Extension = []) => {
  const caret = text.indexOf('|')
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: text.replace('|', ''),
      selection: {anchor: caret},
      extensions: [
        installed,
        EditorState.languageData.of(() => [{autocomplete: source}]),
        EditorView.exceptionSink.of(() => {}),
        extensions,
      ],
    }),
  })
  // Bubble phase on the element CodeMirror listens on: on iOS it defers any Enter
  // that gets this far and lets the split have it.
  view.contentDOM.addEventListener('keydown', event => { reachedCodeMirror.push(event.key) })
  view.focus()
}

const type = (text: string) => {
  const {head} = view.state.selection.main
  view.dispatch({changes: {from: head, insert: text}, selection: {anchor: head + text.length}, userEvent: 'input.type'})
}

const press = (key: string, keyCode = 0) => {
  const event = new KeyboardEvent('keydown', {key, keyCode, bubbles: true, cancelable: true})
  view.contentDOM.dispatchEvent(event)
  return event
}
const pressEnter = () => press('Enter', 13)

const text = () => {
  const {head} = view.state.selection.main
  const doc = view.state.doc.toString()
  return `${doc.slice(0, head)}|${doc.slice(head)}`
}

const wait = (ms = LONG_ENOUGH_MS) => vi.advanceTimersByTimeAsync(ms)

/** Types the last letter, presses Enter, and lets the search for it start. */
const quickEnter = async (letter = 'n') => {
  type(letter)
  expect(completionStatus(view.state)).toBe('pending')
  const event = pressEnter()
  await wait()
  return event
}

const setUp = () => {
  // jsdom has no layout, which CodeMirror measures on an animation frame.
  Object.assign(Range.prototype, {getClientRects: () => []})
  vi.useFakeTimers()
  searches = []
  reachedWindow = []
  reachedCodeMirror = []
  window.addEventListener('keydown', onWindowKey)
}
const tearDown = () => {
  window.removeEventListener('keydown', onWindowKey)
  view.destroy()
  vi.useRealTimers()
}

describe.each([
  {keys: 'desktop', extensions: [], codeMirrorSees: ['Enter']},
  {keys: 'iOS capture', extensions: acceptCompletionOnEnterCapture, codeMirrorSees: []},
])('Enter before the menu is ready, on $keys', ({extensions, codeMirrorSees}) => {
  beforeEach(setUp)
  afterEach(tearDown)

  it.each([
    {before: 'by [[Jane Auste|]]', after: 'by [[Jane Austen|]]'},
    {before: 'by ((Jane Auste|))', after: 'by ((Jane Austen|))'},
    {before: '[[Jane Auste| [x] b]]', after: '[[Jane Austen| [x] b]]'},
    {before: '((Jane Auste| (x)))', after: '((Jane Austen| (x)))'},
  ])('takes the first row once the search in $before settles', async ({before, after}) => {
    open(before, extensions)
    const event = await quickEnter()
    expect(event.defaultPrevented).toBe(true)
    expect(reachedCodeMirror).toEqual(codeMirrorSees)
    expect(reachedWindow).toEqual([])
    expect(text()).toBe(after)

    searches[0].finds('Jane Austen Novels', 'Jane Austin')
    await wait()
    expect(text()).toBe(after.replace('Jane Austen', 'Jane Austen Novels'))
  })

  it('takes the first row of a menu too new to accept a key', async () => {
    open('[[Jane Auste|]]', extensions)
    type('n')
    await wait(60)
    searches[0].finds('Jane Austen Novels')
    await wait(1)
    expect(completionStatus(view.state)).toBe('active')
    pressEnter()
    expect(text()).toBe('[[Jane Austen|]]')
    expect(reachedCodeMirror).toEqual(codeMirrorSees)
    await wait()
    expect(text()).toBe('[[Jane Austen Novels|]]')
    expect(reachedWindow).toEqual([])
  })

  it('waits for every source, not just the fastest', async () => {
    const fast = ({pos}: CompletionContext) => ({from: pos, filter: false, options: [{label: '!'}]})
    open('[[Jane|]]', [extensions, EditorState.languageData.of(() => [{autocomplete: fast}])])
    await quickEnter('t')
    expect(currentCompletions(view.state).map(({label}) => label)).toEqual(['!'])
    expect(text()).toBe('[[Janet|]]')
    searches[0].finds('Janet Frame')
    await wait()
    expect(text()).toBe('[[Janet Frame|]]')
  })

  it('takes nothing in the moment after focus leaves', async () => {
    open('[[Jane|]]', extensions)
    type('t')
    await wait(60)
    searches[0].finds('Janet Frame')
    await wait(1)
    pressEnter()
    // The next retry is the first that may accept, and comes before CodeMirror
    // reports the lost focus.
    await wait(74)
    view.contentDOM.blur()
    await wait()
    expect(text()).toBe('[[Janet|]]')
  })

  it('takes nothing at a caret moved while another search starts', async () => {
    open('[[Jane|]]', extensions)
    await quickEnter('t')
    view.dispatch({selection: {anchor: 3}})
    startCompletion(view)
    await wait()
    searches.at(-1)!.finds('Janet Frame')
    await wait()
    expect(completionStatus(view.state)).toBe('active')
    expect(text()).toBe('[[J|anet]]')
  })

  it('takes nothing once the editor is gone', async () => {
    open('[[Jane|]]', extensions)
    // Removing a focused editor blurs it, which already closes the menu.
    view.contentDOM.blur()
    await wait()
    type('t')
    await wait(60)
    searches[0].finds('Janet Frame')
    await wait(1)
    pressEnter()
    view.destroy()
    await wait()
    expect(text()).toBe('[[Janet|]]')
  })

  it('never takes a row found for a shorter name', async () => {
    open('[[Jan|]]', extensions)
    type('e')
    await wait()
    type('t')
    pressEnter()
    searches[0].finds('Jane Austen')
    await wait()
    expect(text()).toBe('[[Janet|]]')

    expect(searches.map(({query}) => query)).toEqual(['Jane', 'Janet'])
    searches[1].finds('Janet Frame')
    await wait()
    expect(text()).toBe('[[Janet Frame|]]')
  })

  it.each([
    {why: 'typing on', then: () => type('s'), leaves: '[[Janets|]]'},
    {why: 'a caret move', then: () => view.dispatch({selection: {anchor: 3}}), leaves: '[[J|anet]]'},
    {why: 'an edit from elsewhere', then: () => view.dispatch({changes: {from: 0, insert: 'x '}}), leaves: 'x [[Janet|]]'},
    {why: 'Escape', then: () => press('Escape'), leaves: '[[Janet|]]'},
    {why: 'a second Enter and typing on', then: () => { pressEnter(); type('s') }, leaves: '[[Janets|]]'},
    {why: 'leaving the editor', then: () => view.contentDOM.blur(), leaves: '[[Janet|]]'},
  ])('takes nothing after $why', async ({then, leaves}) => {
    open('[[Jane|]]', extensions)
    await quickEnter('t')
    then()
    await wait()
    searches.forEach(search => search.finds('Janet Frame'))
    await wait()
    searches.forEach(search => search.finds('Janet Frame'))
    await wait()
    expect(text()).toBe(leaves)
  })

  it.each<{outcome: string; settle: (search: Search) => void}>([
    {outcome: 'finds nothing', settle: search => search.finds()},
    {outcome: 'fails', settle: search => search.fails()},
  ])('leaves the text alone when the search $outcome, and gives the next Enter back', async ({settle}) => {
    open('[[Jane|]]', extensions)
    await quickEnter('t')
    settle(searches[0])
    await wait()
    expect(text()).toBe('[[Janet|]]')
    expect(reachedWindow).toEqual([])
    expect(vi.getTimerCount()).toBe(0)

    expect(pressEnter().defaultPrevented).toBe(false)
    expect(reachedWindow).toEqual(['Enter'])
  })

  it.each([
    'just some pros|',
    'after [[a link]] pros|',
    'before| [[a link]]',
    'an opener [[ with no close|',
    'an opener [[ before| [[a link]]',
    'an aside (see x|)',
    'an opener (( with no close|',
    '[[a link]] then a closer|]]',
    'an aside (one (two) three|))',
    'an aside ((one) two|))',
    'an opener (( before| ((a ref))',
    '#ta|',
    '::nam|',
  ])('lets Enter split at once in %s', async before => {
    open(before, extensions)
    const event = await quickEnter()
    expect(event.defaultPrevented).toBe(false)
    expect(reachedWindow).toEqual(['Enter'])
    searches[0].finds('some row')
    await wait()
    expect(text()).toBe(before.replace('|', 'n|'))
  })

  it('lets Enter through in a read-only editor', () => {
    open('[[Jane|]]', [extensions, EditorState.readOnly.of(true)])
    type('t')
    expect(completionStatus(view.state)).toBe('pending')
    pressEnter()
    expect(reachedWindow).toEqual(['Enter'])
  })
})

describe('iOS capture outside a reference', () => {
  beforeEach(setUp)
  afterEach(tearDown)

  it('swallows an Enter that a new menu is not ready to take', async () => {
    open('#ta|', acceptCompletionOnEnterCapture)
    type('g')
    await wait(60)
    searches[0].finds('tag')
    await wait(1)
    expect(completionStatus(view.state)).toBe('active')
    expect(pressEnter().defaultPrevented).toBe(true)
    expect(reachedCodeMirror).toEqual([])
    await wait()
    expect(text()).toBe('#tag|')
  })
})

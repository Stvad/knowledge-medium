// @vitest-environment happy-dom
import {CompletionContext, type Completion, type CompletionResult} from '@codemirror/autocomplete'
import {EditorState, type Extension} from '@codemirror/state'
import {EditorView} from '@codemirror/view'
import {describe, expect, it, vi} from 'vitest'
import {referenceTargetTypes} from '@/editor/referenceTargetTypes'
import {backlinkCompletionSource} from '@/utils/backlinkAutocomplete'
import {blockrefCompletionSource} from '@/utils/blockrefAutocomplete'

const accept = (view: EditorView, result: CompletionResult) => {
  const completion = result.options[0] as Completion
  if (typeof completion.apply !== 'function') throw new Error('expected apply function')
  completion.apply(view, completion, result.from, result.to ?? view.state.selection.main.from)
}

/** Accepts the first row of the menu opened at `|`; the result marks the caret
 *  the same way. Every search answers with `name`, block refs with id `target`. */
const acceptAt = async (marked: string, name = 'Alice', extensions: Extension = []) => {
  const caret = marked.indexOf('|')
  const state = EditorState.create({
    doc: marked.slice(0, caret) + marked.slice(caret + 1),
    selection: {anchor: caret},
    extensions,
  })
  const search = vi.fn()
  const view = new EditorView({state})
  try {
    const context = new CompletionContext(state, caret, true)
    const result = await backlinkCompletionSource({
      getAliases: async (...args) => { search(...args); return [name] },
    })(context) ?? await blockrefCompletionSource({
      searchBlocks: async (...args) => { search(...args); return [{id: 'target', content: name}] },
    })(context)
    expect(result).not.toBeNull()
    accept(view, result!)
    const doc = view.state.doc.toString()
    const {head} = view.state.selection.main
    return {text: `${doc.slice(0, head)}|${doc.slice(head)}`, query: search.mock.calls[0][0], targetTypes: search.mock.calls[0][1]}
  } finally { view.destroy() }
}

describe('reference completion token replacement', () => {
  it.each([
    {why: 'an auto-closed parenthesis', text: '[[Mercury (plan|)]]', name: 'Mercury (planet)', query: 'Mercury (plan', expected: '[[Mercury (planet)]]|'},
    {why: 'an auto-closed bracket', text: '[[Array [x|]]]', name: 'Array [xs]', query: 'Array [x', expected: '[[Array [xs]]]|'},
    {why: 'the rest of a name', text: '[[Jane Aus|en]] wrote', name: 'Jane Austen', query: 'Jane Aus', expected: '[[Jane Austen]]| wrote'},
    {why: 'a space', text: '[[foo| ]] bar', query: 'foo', expected: '[[Alice]]| bar'},
    {why: 'a stray bracket', text: '[[foo| a] b]] c', query: 'foo', expected: '[[Alice]]| c'},
    {why: 'the rest of a block search', text: '((Jane Aus|en)) wrote', query: 'Jane Aus', expected: '((target))| wrote'},
    {why: 'a space, in a block ref', text: '((foo| )) bar', query: 'foo', expected: '((target))| bar'},
    {why: 'an auto-closed parenthesis, in a block ref', text: '((foo (bar|)))', query: 'foo (bar', expected: '((target))|'},
    {why: 'balanced parentheses, in a block ref', text: '((foo| f(x) bar)) baz', query: 'foo', expected: '((target))| baz'},
  ])('replaces $why before the closer: $text', async ({text, name, query, expected}) => {
    expect(await acceptAt(text, name)).toMatchObject({text: expected, query})
  })

  it.each([
    {why: 'nothing closes it', text: '[[foo| trailing prose', expected: '[[Alice]]| trailing prose'},
    {why: 'nothing closes it', text: '((foo| trailing prose', expected: '((target))| trailing prose'},
    {why: 'the closer is a later link\'s', text: '[[foo| and [[bar]]', expected: '[[Alice]]| and [[bar]]'},
    {why: 'the closer is a later block ref\'s', text: '((foo| and ((bar))', expected: '((target))| and ((bar))'},
    {why: 'another link comes before the closer', text: '[[foo| and [[bar]] baz]]', expected: '[[Alice]]| and [[bar]] baz]]'},
    {why: 'another link ends where it does', text: '[[foo| and [[bar]]]]', expected: '[[Alice]]| and [[bar]]]]'},
    {why: 'the brackets close prose', text: '[[foo| at a[b[0]] end', expected: '[[Alice]]| at a[b[0]] end'},
    {why: 'the parentheses close prose', text: '((foo| at f(g(x)) end', expected: '((target))| at f(g(x)) end'},
    {why: 'a closer pair inside it comes first', text: '[[outer [[in|ner [x]] tail]]', expected: '[[outer [[Alice]]|ner [x]] tail]]'},
    {why: 'balanced brackets end in a closer pair', text: '((foo| f(g(x)) bar))', expected: '((target))| f(g(x)) bar))'},
    {why: 'the closer is the enclosing parentheses\'', text: '(per Smith (2020, ((foo|see [[Bob]]))', expected: '(per Smith (2020, ((target))|see [[Bob]]))'},
    {why: 'the closer is the enclosing call\'s', text: 'f(g(((foo|x)) tail', expected: 'f(g(((target))|x)) tail'},
    {why: 'the closer is on the next line', text: '[[foo| a\nb]]', expected: '[[Alice]]| a\nb]]'},
  ])('keeps the text after the caret when $why: $text', async ({text, expected}) => {
    expect((await acceptAt(text)).text).toBe(expected)
  })

  it.each([
    {text: '[[foo [bar|]]', expected: '[[Alice]]|'},
    {text: '[[foo [a| b] c]]]', expected: '[[Alice]]|]'},
    {text: '[[foo| [x]]] c', expected: '[[Alice]]| c'},
    {text: '((foo (bar| (x)))) c', expected: '((target))| c'},
    {text: '[[foo|]]]', expected: '[[Alice]]|]'},
    {text: '((foo (bar|))', expected: '((target))|'},
    {text: '(see ((foo|)))', expected: '(see ((target))|)'},
    {text: '(see ((foo|))', expected: '(see ((target))|'},
    {text: '(see ((foo| bar)) there)', expected: '(see ((target))| there)'},
    {text: '(see ((foo (bar|))))', expected: '(see ((target))|)'},
    {text: '(see ((foo (bar|)))', expected: '(see ((target))|)'},
    {text: '[label](((foo (bar|)))', expected: '[label](((target))|)'},
    {text: '((foo (bar| x)) more)', expected: '((target))| more)'},
  ])('splits a longer bracket run between the name and the closer: $text', async ({text, expected}) => {
    expect((await acceptAt(text)).text).toBe(expected)
  })

  it.each([
    {text: '[[outer [[inn|er]] tail]]', query: 'inn', expected: '[[outer [[Alice]]| tail]]'},
    {text: '[[unclosed and [[ba|r]]', query: 'ba', expected: '[[unclosed and [[Alice]]|'},
    {text: '((unclosed and ((ba|r))', query: 'ba', expected: '((unclosed and ((target))|r))'},
    {text: '[[[foo|]]]', query: '[foo', expected: '[[Alice]]|'},
    {text: '[label](((foo|)))', query: 'foo', expected: '[label](((target))|)'},
  ])('starts at the nearest opener: $text', async ({text, query, expected}) => {
    expect(await acceptAt(text)).toMatchObject({text: expected, query})
  })

  it.each([
    {text: '((foo (bar|)))', expected: '((target))|', targetTypes: ['person']},
    {text: '[[foo|', expected: '[[Alice]]|', targetTypes: ['person']},
    {text: '[[foo| tail]] prose', expected: '[[Alice]]| prose', targetTypes: []},
    {text: 'prose [[foo|]]', expected: 'prose [[Alice]]|', targetTypes: []},
    {text: '[[foo| prose', expected: '[[Alice]]| prose', targetTypes: []},
  ])('searches the property\'s types only when the reference is the whole value: $text', async ({text, expected, targetTypes}) => {
    expect(await acceptAt(text, 'Alice', referenceTargetTypes.of(['person']))).toMatchObject({text: expected, targetTypes})
  })

  it.each([
    {text: '[[Alice]]', pos: 4, expected: '[[Bob]]', kind: 'alias'},
    {text: '((Alice))', pos: 4, expected: '((target))', kind: 'block'},
  ])('replaces the rest of a whole constrained token: $text', async ({text, pos, expected, kind}) => {
    const state = EditorState.create({doc: text, extensions: [referenceTargetTypes.of(['person'])]})
    const view = new EditorView({state})
    try {
      const source = kind === 'alias'
        ? backlinkCompletionSource({getAliases: async () => ['Bob']})
        : blockrefCompletionSource({searchBlocks: async () => [{id: 'target', content: 'Bob'}]})
      const result = await source(new CompletionContext(state, pos, true))
      expect(result).not.toBeNull()
      accept(view, result!)
      expect(view.state.doc.toString()).toBe(expected)
    } finally { view.destroy() }
  })

  it('does not consume a nested opener as part of a whole token', async () => {
    const state = EditorState.create({doc: '((foo((bar))', extensions: [referenceTargetTypes.of(['person'])]})
    const view = new EditorView({state})
    try {
      const result = await blockrefCompletionSource({searchBlocks: async () => [{id: 'target', content: 'Bob'}]})(new CompletionContext(state, 5, true))
      expect(result).not.toBeNull()
      accept(view, result!)
      expect(view.state.doc.toString()).toBe('((target))((bar))')
    } finally { view.destroy() }
  })
})

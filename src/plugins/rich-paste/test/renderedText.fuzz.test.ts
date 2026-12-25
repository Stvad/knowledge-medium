// @vitest-environment happy-dom
/**
 * Fuzz suite for what a rich paste SHOWS — see `src/test/fuzz.ts` for the
 * smoke/deep tier mechanics. `htmlToOutline.fuzz.test.ts` checks that no
 * letter or digit is lost; it cannot see two words run together, or markdown
 * syntax showing as text.
 *
 * What it should show is known apart from the converter: from the tree a spec
 * parser (parse5) builds, where a block or a `<br>` ends the word before it and
 * inline markup does not, or from the text each case was written with. What it
 * does show is read back with the app's own renderer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import { renderMarkdownHtml } from '@/markdown/renderMarkdownHtml'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import type { OutlineNode } from '@/utils/markdownParser'
import { convertClipboardHtml } from '../htmlToOutline'

type ParsedNode = DefaultTreeAdapterTypes.Node

/** A spec parser in the converter's reach: happy-dom's own builds trees no
 *  browser does (a link in a table cell closes the link around the table). */
class SpecDOMParser {
  parseFromString(html: string): {body: Node} {
    const toDom = (node: ParsedNode): Node[] => {
      if (node.nodeName === '#text') return [document.createTextNode((node as DefaultTreeAdapterTypes.TextNode).value)]
      if (!('tagName' in node)) return []
      const element = document.createElement(node.tagName)
      for (const {name, value} of node.attrs) element.setAttribute(name, value)
      element.append(...node.childNodes.flatMap(toDom))
      return [element]
    }
    return {body: toDom(bodyOf(parse(html)))[0]}
  }
}

const bodyOf = (tree: DefaultTreeAdapterTypes.Document): ParsedNode => {
  const root = tree.childNodes.find(node => node.nodeName === 'html') as DefaultTreeAdapterTypes.Element
  return root.childNodes.find(node => node.nodeName === 'body')!
}

beforeAll(() => { vi.stubGlobal('DOMParser', SpecDOMParser) })
afterAll(() => { vi.unstubAllGlobals() })

/** The markdown of the blocks an html-only clipboard pastes, in document order. */
const pastedMarkdown = (html: string): string[] => {
  const result = convertClipboardHtml(html, '')
  if (result.kind === 'plain') return []
  if (result.kind === 'inline') return [result.markdown]
  const inOrder = (nodes: readonly OutlineNode[]): string[] =>
    nodes.flatMap(node => [node.content, ...inOrder(node.children ?? [])])
  return inOrder(result.blocks)
}

/** The text a block shows, with a space wherever a line starts or ends. */
const shownText = (markdown: string): string => {
  const element = document.createElement('div')
  element.innerHTML = renderMarkdownHtml(markdown)
  for (const block of element.querySelectorAll('p, ul, ol, li, blockquote, h1, h2, h3, h4, h5, h6, table, tr, td, th, pre, br')) {
    block.before(' ')
    block.after(' ')
  }
  return element.textContent ?? ''
}

const words = (text: string): string[] => text.split(/\s+/).filter(Boolean)

/** A property that lets the current task end every few hundred cases:
 *  happy-dom's query caches hold every parsed document alive until it does. */
const pasteProperty = <T>(arb: fc.Arbitrary<T>, predicate: (value: T) => void) => {
  let cases = 0
  return fc.asyncProperty(arb, async value => {
    predicate(value)
    if (++cases % 300 === 0) await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('convertClipboardHtml: word boundaries', () => {
  interface Element {tag: string; children: readonly Content[]}
  type Content = Element | 'word' | 'break' | 'blank line' | 'hash' | 'space' | 'dropped image'

  const {content} = fc.letrec<{content: Content; children: Content[]}>(tie => {
    const element = (...tags: string[]) => fc.record({tag: fc.constantFrom(...tags), children: tie('children')})
    return {
      content: fc.oneof(
        {depthSize: 'small', withCrossShrink: true},
        {weight: 7, arbitrary: fc.constant<Content>('word')},
        {weight: 3, arbitrary: fc.constantFrom<Content>('break', 'break', 'blank line')},
        {weight: 2, arbitrary: fc.constantFrom<Content>('hash', 'hash', 'space', 'dropped image')},
        {weight: 3, arbitrary: element('p', 'div', 'h3', 'blockquote', 'section', 'details')},
        {weight: 3, arbitrary: element('b', 'i', 'span', 'a', 'del')},
        {weight: 4, arbitrary: element('ul', 'ol', 'dl', 'table', 'table')},
      ),
      children: fc.array(tie('content'), {maxLength: 6}),
    }
  })

  const INLINE = new Set(['b', 'i', 'span', 'a', 'del'])

  /** `node` as HTML. A list's or a table row's children are shared out, three
   *  to an item or cell. */
  const write = (node: Content, nextWord: () => string): string => {
    switch (node) {
      case 'word': return nextWord()
      case 'break': return '<br>'
      case 'blank line': return '<br><br>'
      case 'hash': return ' #'
      case 'space': return ' '
      case 'dropped image': return '<img src="data:x">'
    }
    const {tag} = node
    const children = node.children.map(child => write(child, nextWord))
    const each = (...tags: string[]) =>
      Array.from({length: Math.ceil(children.length / 3)}, (_, i) => {
        const inside = tags[i % tags.length]
        return `<${inside}>${children.slice(3 * i, 3 * i + 3).join('')}</${inside}>`
      }).join('')
    switch (tag) {
      case 'a': return `<a href="https://e.com/">${children.join('')}</a>`
      case 'ul':
      case 'ol': return `<${tag}>${each('li')}</${tag}>`
      case 'dl': return `<dl>${each('dt', 'dd')}</dl>`
      case 'table': return `<table><tbody><tr>${each('td')}</tr><tr><td>${nextWord()}</td></tr></tbody></table>`
      default: return `<${tag}>${children.join('')}</${tag}>`
    }
  }

  /** The text a browser shows for a parsed tree, with a space where a line ends. */
  const browserText = (node: ParsedNode): string => {
    if ('value' in node) return node.value
    if (node.nodeName === 'br') return ' '
    const text = 'childNodes' in node ? node.childNodes.map(browserText).join('') : ''
    return INLINE.has(node.nodeName) || node.nodeName === 'img' ? text : ` ${text} `
  }

  const caseArb = fc.array(content, {minLength: 1, maxLength: 4}).map(nodes => {
    let count = 0
    return nodes.map(node => write(node, () => `w${count++}w`)).join('')
  })

  it('shows the words of the HTML, none run together, cut, or beside stray syntax', async () => {
    const shapes: Record<string, RegExp> = {
      'text before a block in a cell': /<td>[^<]*w<(p|div|ul|ol|dl|section)>/,
      'an empty block between texts': /w<(p|div|section)><\/\1>w/,
      'a break at the edge of markup': /<(b|i|a|del)( [^>]*)?><br>\w|w<br><\/(b|i|a|del)>/,
      'a blank line inside markup': /<(b|i|a|del)( [^>]*)?>\w+<br><br>\w/,
      'a table in a link': /<a [^>]*>((?!<\/a>).)*<table>/,
      'a hash closing a heading': / #<\/h3>/,
    }
    const reached = new Map(Object.keys(shapes).map(shape => [shape, 0]))
    await fc.assert(
      pasteProperty(caseArb, html => {
        for (const [shape, pattern] of Object.entries(shapes)) {
          if (pattern.test(html)) reached.set(shape, reached.get(shape)! + 1)
        }
        const blocks = pastedMarkdown(html)
        const context = JSON.stringify({html, blocks})
        expect(blocks.flatMap(block => words(shownText(block))), context).toEqual(words(browserText(bodyOf(parse(html)))))
        // A line break or space has a plain spelling; as a reference it would
        // show in the editor and hide the text from search.
        expect(blocks.filter(block => /&#x(A|20);/.test(block)), context).toEqual([])
      }),
      fuzzParams(500),
    )
    if (isSmokeTier()) for (const [shape, count] of reached) expect(count, shape).toBeGreaterThan(1)
  }, fuzzTestTimeout())
})

describe('convertClipboardHtml: text that looks like markdown', () => {
  const tokenArb = fc.oneof(
    {weight: 3, arbitrary: fc.constantFrom('foo', 'bar', 'x', '1', '2.', '3)')},
    {weight: 4, arbitrary: fc.constantFrom(
      '_', '__', '*', '**', '~', '~~', '`', '``', '#', '# a', '-', '- b', '+', '>', '|', 'a|b', '\\', '\\*', '\\#',
      '[x]', '[x](y)', '![x](y)', '<b>', '<!-- c -->', '&amp;', '&#35;', '&copy;', '---', '===', ':', '1.', '10)',
      'www.e.com', 'https://e.com/a_b_c', 'https://e.com/?a=1&copy=2', 'a@b.co', 'http://x.y/_z_',
      '[^1]', '[^1]: n', '[a]: b', '```', '~~~', '$x$', 'é', '👨‍👩‍👧', 'snake_case_name', '{{x}}', '| - |',
    )},
  )
  const textArb = fc.array(fc.tuple(tokenArb, fc.constantFrom(' ', '')), {minLength: 1, maxLength: 5})
    .map(parts => parts.flat().join('').trim())
  const spanArb = fc.record({
    tag: fc.constantFrom('', '', '', '', '', 'b', 'i', 'del', 'code', 'a'),
    text: textArb,
    after: fc.constantFrom(' ', ' ', ''),
  })
  const blockArb = fc.record({
    tag: fc.constantFrom('p', 'p', 'h2', 'li', 'blockquote', 'td', 'pre'),
    spans: fc.array(spanArb, {minLength: 1, maxLength: 4}),
  })

  const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const written = ({tag, spans}: {tag: string; spans: {tag: string; text: string; after: string}[]}): {html: string; text: string} => {
    const text = spans.map(span => span.text + span.after).join('')
    const inside = spans.map(span => {
      const open = span.tag === 'a' ? 'a href="https://l.com/p"' : span.tag
      return (span.tag ? `<${open}>${escaped(span.text)}</${span.tag}>` : escaped(span.text)) + span.after
    }).join('')
    if (tag === 'td') return {html: `<table><tr><td>${inside}</td><td>z</td></tr></table>`, text: `${text}z`}
    if (tag === 'li') return {html: `<ul><li>${inside}</li></ul>`, text}
    if (tag === 'pre') return {html: `<pre><code>${escaped(text)}</code></pre>`, text}
    return {html: `<${tag}>${inside}</${tag}>`, text}
  }

  it('shows every character of the text and no other', async () => {
    const withoutSpaces = (text: string) => text.replace(/\s+/g, '')
    await fc.assert(
      pasteProperty(fc.array(blockArb, {minLength: 1, maxLength: 2}), blocks => {
        const parts = blocks.map(written)
        const html = parts.map(part => part.html).join('')
        const markdown = pastedMarkdown(html)
        expect(withoutSpaces(markdown.map(shownText).join('')), JSON.stringify({html, markdown}))
          .toBe(withoutSpaces(parts.map(part => part.text).join('')))
      }),
      fuzzParams(200),
    )
  }, fuzzTestTimeout())
})

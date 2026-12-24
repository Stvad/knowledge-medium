// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { HTML_DOCUMENT_TYPE } from '@/data/blockTypes'
import { hasScripts } from '@/plugins/html-document/useDocumentScripts'
import { renderKeys } from '../documents/cheatSheet'
import { handbookOutline, tutorialOutline, type TutorialNode } from '../outline'

const htmlDocumentsIn = (nodes: readonly TutorialNode[]): string[] =>
  nodes.flatMap(node => [
    ...(node.types?.includes(HTML_DOCUMENT_TYPE) ? [node.content] : []),
    ...htmlDocumentsIn(node.children ?? []),
  ])

describe('the seeded HTML documents', () => {
  // A document with scripts renders behind a "Run scripts" offer; the
  // diagrams and cheat sheets must show on first open.
  it('hold scripts only in the demos that are there to show the prompt', () => {
    const documents = htmlDocumentsIn([...tutorialOutline(), ...handbookOutline()])
    expect(documents.length).toBeGreaterThan(4)
    expect(new Set(documents.filter(hasScripts).map(source => source.match(/<title>(.*?)<\/title>/)?.[1])))
      .toEqual(new Set(['Focus timer']))
  })
})

describe('renderKeys', () => {
  it('turns each key of a chord into a key cap and leaves text as text', () => {
    expect(renderKeys('`Cmd+Shift+L` then click'))
      .toBe('<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> then click')
  })

  it('keeps a trailing + as the key itself and splits key sequences on spaces', () => {
    expect(renderKeys('`Cmd++`')).toBe('<kbd>Cmd</kbd>+<kbd>+</kbd>')
    expect(renderKeys('`d d`')).toBe('<kbd>d</kbd> <kbd>d</kbd>')
  })

  it('reads a double-backtick span holding a lone backtick', () => {
    expect(renderKeys('`` Ctrl+Shift+` ``')).toBe('<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>`</kbd>')
  })

  it('escapes markup in keys and text', () => {
    expect(renderKeys('`<` & more')).toBe('<kbd>&lt;</kbd> &amp; more')
  })
})

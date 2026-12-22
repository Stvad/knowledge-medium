// @vitest-environment happy-dom
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { expect, it, vi } from 'vitest'
import { placeCursorAtCoords } from '@/utils/codemirror'

const ID = '0b0c3a52-7c1e-4a53-9a51-0d6f3f1b2c3d'

/** Where the caret ends up when the click maps to `hit` in `doc`. */
const caretAfterClickAt = (doc: string, hit: number): number => {
  const view = new EditorView({parent: document.body, state: EditorState.create({doc})})
  try {
    vi.spyOn(view, 'posAtCoords').mockReturnValue(hit)
    placeCursorAtCoords(view, {x: 0, y: 0})
    return view.state.selection.main.head
  } finally {
    view.destroy()
  }
}

it.each([
  ['a block reference', `Read ((${ID})) today`, `Read ((${ID}))`],
  ['an embed', `!((${ID}))`, `!((${ID}))`],
  ['a labelled reference', `See [the book](((${ID}))) today`, `See [the book](((${ID})))`],
])('a click that lands on the id of %s puts the caret after it', (_, doc, upToEnd) => {
  expect(caretAfterClickAt(doc, doc.indexOf(ID) + 12)).toBe(upToEnd.length)
})

it('leaves every other position as clicked', () => {
  const doc = `Read ((${ID})) (today) [[Some page]]`
  for (const at of ['Read'.length, doc.indexOf('((') , doc.indexOf(' (today'), doc.indexOf('day'), doc.indexOf('page')]) {
    expect(caretAfterClickAt(doc, at)).toBe(at)
  }
})

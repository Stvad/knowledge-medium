import { useLayoutEffect, useRef } from 'react'
import { EditorState, Text } from '@codemirror/state'
import { EditorView, highlightSpecialChars, lineNumbers } from '@codemirror/view'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { Chunk, unifiedMergeView } from '@codemirror/merge'
import { createTypeScriptConfig } from '@/utils/codemirror.js'
import { HIDDEN_CHARACTER_IN_LINE, hiddenCharacterLabel } from './hiddenCharacters.js'

export interface ReviewedCode {
  code: string
  /** The version the user approved before: the review then shows only what changed. */
  original?: string
}

const placeholder = (code: number): HTMLElement => {
  const span = document.createElement('span')
  span.className = 'cm-hidden-character'
  span.textContent = hiddenCharacterLabel(code)
  return span
}

const theme = EditorView.theme({
  '.cm-hidden-character': {color: 'hsl(var(--destructive))', fontWeight: '600'},
  '.cm-gutters': {background: 'transparent', border: 'none'},
})

/** Read-only, syntax-highlighted source with hidden characters made visible; given
 *  `original`, a unified diff with unchanged stretches collapsed. The editor is built
 *  in a layout effect so its lines exist before the enclosing review box's ref runs:
 *  that box judges whether the review fits without scrolling as it attaches. */
export const SourceReview = ({code, original}: ReviewedCode) => {
  const host = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: code,
        extensions: [
          ...createTypeScriptConfig(),
          syntaxHighlighting(defaultHighlightStyle, {fallback: true}),
          highlightSpecialChars({addSpecialChars: HIDDEN_CHARACTER_IN_LINE, render: placeholder}),
          lineNumbers(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          theme,
          ...(original === undefined ? [] : [unifiedMergeView({
            original,
            mergeControls: false,
            collapseUnchanged: {margin: 3, minSize: 4},
          })]),
        ],
      }),
    })
    return () => view.destroy()
  }, [code, original])

  return <div ref={host} data-testid="source-review" />
}

/** "2 changes" for a diff review. Not a line count: a chunk snaps to whole lines,
 *  so an insertion at a line's end also spans the line it lands on. */
export const changeSummary = (original: string, code: string): string => {
  const changes = Chunk.build(Text.of(original.split('\n')), Text.of(code.split('\n'))).length
  return `${changes} ${changes === 1 ? 'change' : 'changes'} since your approval · unchanged lines collapsed`
}

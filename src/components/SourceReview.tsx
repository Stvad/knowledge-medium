import { useLayoutEffect, useRef } from 'react'
import { EditorState, Text } from '@codemirror/state'
import { EditorView, highlightSpecialChars, lineNumbers } from '@codemirror/view'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { Chunk, unifiedMergeView, type DiffConfig } from '@codemirror/merge'
import { createTypeScriptConfig } from '@/utils/codemirror.js'
import { HIDDEN_CHARACTER, hiddenCharacterLabel } from './hiddenCharacters.js'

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

/** The merge view's own default: past it a stretch is marked changed whole rather than
 *  diffed further, which keeps a large rewrite from stalling the page. */
const DIFF_CONFIG: DiffConfig = {scanLimit: 500}

/** Read-only, syntax-highlighted source with hidden characters made visible; given
 *  `original`, a unified diff with unchanged stretches collapsed. */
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
          highlightSpecialChars({addSpecialChars: HIDDEN_CHARACTER, render: placeholder}),
          lineNumbers(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          theme,
          ...(original === undefined ? [] : [unifiedMergeView({
            original,
            diffConfig: DIFF_CONFIG,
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

/** How many separate places changed: the chunks the diff view shows. */
export const changeCount = (original: string, code: string): number =>
  Chunk.build(Text.of(original.split('\n')), Text.of(code.split('\n')), DIFF_CONFIG).length

import type { ReactNode } from 'react'
import type { Block } from '@/data/block.js'
import { useBlockTitleTextClass } from './blockTitleText.js'
import { useGutterText } from './BlockGutter.js'

/** Must wrap as CodeMirror's `lineWrapping` does (`break-spaces`), or entering
 *  edit mode moves words to other lines. Not `pre-wrap` in the editor instead:
 *  it puts the caret after a full line's space where the editor clips it. */
const DEFAULT_LAYOUT = 'min-h-[1.7em] whitespace-break-spaces max-w-full'

/** The layout and typography of a block's own read-mode text. */
export function BlockReadText({block, as: Container = 'div', className, layoutClassName, children}: {
  block: Block
  as?: 'div' | 'span'
  className?: string
  layoutClassName?: string
  children: ReactNode
}) {
  const titleClass = useBlockTitleTextClass(block)
  const gutterText = useGutterText(block)
  const inline = Container === 'span'
  const classes = [
    'block-read-text',
    layoutClassName ?? DEFAULT_LAYOUT,
    className,
    titleClass,
  ].filter(Boolean).join(' ')

  return <Container ref={inline ? undefined : gutterText} className={classes}>{children}</Container>
}

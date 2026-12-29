import type { ReactNode } from 'react'
import type { Block } from '@/data/block.js'
import { useBlockTitleTextClass } from './blockTitleText.js'
import { useGutterText } from './BlockGutter.js'

/** `break-spaces` is what CodeMirror's `lineWrapping` sets on the block editor.
 *  Under `pre-wrap` a line's last word may leave no room for the space after it,
 *  so entering edit mode would rewrap the text. Matching here and not in the
 *  editor keeps the caret after that space inside the editor, which clips. */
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

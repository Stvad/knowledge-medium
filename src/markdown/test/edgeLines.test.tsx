import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { rehypeTrimBlockSeparators } from '@/markdown/blockSeparators.js'
import { rehypeKeepEdgeLines } from '@/markdown/edgeLines.js'

// The block surface's own plugin order: the separator trim runs first, as the
// renderer appends this plugin after every extension's.
const render = (content: string) => renderToStaticMarkup(
  <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeTrimBlockSeparators, rehypeKeepEdgeLines]}>
    {content}
  </Markdown>,
)

describe('rehypeKeepEdgeLines', () => {
  it('keeps each trailing newline as a line after the content', () => {
    expect(render('a\n')).toBe('<p>a</p>\n')
    expect(render('a\n\n')).toBe('<p>a</p>\n\n')
  })

  it('keeps each leading newline as a line before the content', () => {
    expect(render('\n\na')).toBe('\n\n<p>a</p>')
  })

  it('counts lines, not the spaces on them', () => {
    expect(render('\n  a  \n  \n')).toBe('\n<p>a</p>\n\n')
  })

  it('leaves content with no edge newlines as it was', () => {
    expect(render('a\n\nb')).toBe('<p>a</p>\n<p>b</p>')
  })

  it('keeps trailing lines after a list', () => {
    expect(render('- x\n\n')).toMatch(/<\/ul>\n\n$/)
  })

  it('does not repeat blank lines a node already holds', () => {
    // An unclosed fence runs to the end of the content and draws its trailing
    // lines inside the `pre`; a closed one leaves them to the edge.
    expect(render('```\nx\n\n')).toBe('<pre><code>x\n\n</code></pre>')
    expect(render('```\nx\n```\n\n')).toBe('<pre><code>x\n</code></pre>\n\n')
  })

  it('draws every line of whitespace-only content', () => {
    // Nothing else draws a line, so n breaks are n + 1 lines, as in the editor.
    expect(render('\n')).toBe('\n\n')
    expect(render('')).toBe('')
  })
})

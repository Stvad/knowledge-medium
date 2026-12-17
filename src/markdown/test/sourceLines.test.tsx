import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { rehypeTrimBlockSeparators } from '@/markdown/blockSeparators.js'
import { rehypeDrawSourceLines } from '@/markdown/sourceLines.js'

// The block surface's own plugin order: the separator trim runs first, as the
// renderer appends this plugin after every extension's.
const render = (content: string) => renderToStaticMarkup(
  <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeTrimBlockSeparators, rehypeDrawSourceLines]}>
    {content}
  </Markdown>,
)

describe('rehypeDrawSourceLines', () => {
  it('draws each trailing newline as a line after the content', () => {
    expect(render('a\n')).toBe('<p>a</p>\n')
    expect(render('a\n\n')).toBe('<p>a</p>\n\n')
  })

  it('draws each leading newline as a line before the content', () => {
    expect(render('\n\na')).toBe('\n\n<p>a</p>')
  })

  it('counts lines, not the spaces on them', () => {
    expect(render('\n  a  \n  \n')).toBe('\n<p>a</p>\n\n')
  })

  it('counts every line ending the parser does', () => {
    expect(render('a\r\r')).toBe('<p>a</p>\n\n')
  })

  it('draws every blank line between two blocks', () => {
    expect(render('a\n\nb')).toBe('<p>a</p>\n<p>b</p>')
    expect(render('a\n\n\n\nb')).toBe('<p>a</p>\n\n\n<p>b</p>')
  })

  it('draws every blank line between nested blocks', () => {
    expect(render('> a\n>\n>\n> b')).toBe('<blockquote><p>a</p>\n\n<p>b</p></blockquote>')
    expect(render('- a\n\n\n- b')).toBe('<ul><li><p>a</p></li>\n\n<li><p>b</p></li></ul>')
  })

  // Raw HTML is never parsed into elements here, so it draws as a line of
  // text, and the first newline after it only ends that line.
  it('draws one more newline after a line of text than after a block', () => {
    expect(render('<div>x</div>\n\n')).toBe('&lt;div&gt;x&lt;/div&gt;\n\n\n')
    expect(render('<div>x</div>\n\nb')).toBe('&lt;div&gt;x&lt;/div&gt;\n\n<p>b</p>')
  })

  it('counts a generated footnotes section as the block it draws as', () => {
    expect(render('a[^1]\n\n[^1]: note\n\n')).toMatch(/<\/section>\n\n$/)
  })

  // A link definition renders nothing, but it is no blank line either.
  it('draws only blank lines, not lines that render nothing', () => {
    expect(render('text\n\n[id]: https://example.com')).toBe('<p>text</p>\n')
    expect(render('text\n\n[a]: https://a.example\n[b]: https://b.example')).toBe('<p>text</p>\n')
    expect(render('a\n\n[id]: https://example.com\n\nb')).toBe('<p>a</p>\n\n<p>b</p>')
    expect(render('[id]: https://example.com\n\n')).toBe('\n\n')
  })

  it('does not count lines a node already holds', () => {
    // An unclosed fence runs to the end of the content, so its trailing lines
    // are its own; a closed one leaves them to the edge.
    expect(render('```\nx\n\n')).toBe('<pre><code>x\n\n</code></pre>')
    expect(render('```\nx\n```\n\n')).toBe('<pre><code>x\n</code></pre>\n\n')
  })

  it('draws every line of whitespace-only content', () => {
    expect(render('\n')).toBe('\n\n')
    expect(render('')).toBe('')
  })
})

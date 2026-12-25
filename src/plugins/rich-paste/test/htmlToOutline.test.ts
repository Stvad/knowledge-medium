// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { parseMarkdownToBlocks, type OutlineNode } from '@/utils/markdownParser'
import { convertClipboardHtml, type ClipboardHtmlConversion } from '../htmlToOutline'
import chatgptAnswer from './fixtures/chatgpt-answer.html?raw'
import chromePartialHeading from './fixtures/chrome-partial-heading.html?raw'
import googleDocs from './fixtures/google-docs.html?raw'
import googleSheetsCell from './fixtures/google-sheets-cell.html?raw'
import googleSheetsRange from './fixtures/google-sheets-range.html?raw'
import jetbrains from './fixtures/jetbrains.html?raw'
import vscode from './fixtures/vscode.html?raw'
import wikipediaChrome from './fixtures/wikipedia-chrome.html?raw'

/** What the browser put in `text/plain` beside the html, where a test
 *  doesn't care: present, and carrying no outliner references. */
const PLAIN_TEXT = 'copied text'
const convert = (html: string, plainText = PLAIN_TEXT) => convertClipboardHtml(html, plainText)

/** The converted outline as content lines, each indented two spaces per
 *  level (only a block's FIRST line — a multi-line block's later lines are
 *  its content verbatim). */
const outline = (html: string): string[] => {
  const result = convert(html)
  if (result.kind !== 'outline') throw new Error(`expected an outline, got ${JSON.stringify(result)}`)
  const lines = (nodes: readonly OutlineNode[], depth: number): string[] =>
    nodes.flatMap(node => ['  '.repeat(depth) + node.content, ...lines(node.children ?? [], depth + 1)])
  return lines(result.blocks, 0)
}

const plain: ClipboardHtmlConversion = {kind: 'plain'}

describe('convertClipboardHtml: sources', () => {
  it('Google Docs: unwraps the bold wrapper, reads styled spans, nests the stray sub-list', () => {
    expect(outline(googleDocs)).toEqual([
      '# Project plan',
      '  This doc covers the **launch**, with an *optional* stretch goal and a ~~cut~~ feature. See [the spec](https://example.com/spec).',
      '  ## Milestones',
      '    Design review',
      '      Mockups',
      '    Beta',
      '    | Owner | Date  |\n| ----- | ----- |\n| Ana   | May 1 |',
    ])
  })

  it('a web article (Chrome): sections under headings, a list under its paragraph, links kept', () => {
    expect(outline(wikipediaChrome)).toEqual([
      '## History',
      '  **Foo** was founded in 1901 by [Jane Doe](https://en.wikipedia.org/wiki/Jane_Doe). Its notable products:',
      '    The *Widget*',
      // A relative link has nothing to point at once pasted: its text stays.
      '    A gadget with a relative link',
      '  It later moved to Ohio.',
    ])
  })

  it('a chat answer: code without the UI chrome, numbered list, nested list, table', () => {
    expect(outline(chatgptAnswer)).toEqual([
      '### Setup',
      '  Install the package:',
      '  ```bash\nnpm install foo\n```',
      '  Then:',
      '    1. Import it',
      '    2. Call `init()` with:',
      '      a **name**',
      '      an optional *timeout*',
      '  | Option | Default |\n| ------ | ------- |\n| debug  | `false` |',
      "  That's it.",
    ])
  })

  it('a spreadsheet range becomes one table block, its first row the header', () => {
    expect(outline(googleSheetsRange)).toEqual(['| Name | Score |\n| ---- | ----- |\n| Ann  | 7     |'])
  })

  it('keeps the selection\'s edge spaces on an inline paste', () => {
    expect(convert('<strong>bold</strong> ', 'bold ')).toEqual({kind: 'inline', markdown: '**bold** '})
    expect(convert(' <a href="https://e.com/">x</a>', ' x')).toEqual({kind: 'inline', markdown: ' [x](https://e.com/)'})
  })

  it('keeps a lone web or chat code block whole, with its language', () => {
    const code = 'const a = 1\n# not a heading\n- nor a bullet'
    expect(outline(`<pre><code class="language-js">${code}</code></pre>`)).toEqual([`\`\`\`js\n${code}\n\`\`\``])
  })

  const deferring = [
    ['Chrome copying words of a heading (computed bold is not emphasis)', chromePartialHeading],
    ['a single spreadsheet cell', googleSheetsCell],
    ['VS Code (styled divs, no structure)', vscode],
    ['JetBrains (one <pre>)', jetbrains],
  ]

  it.each(deferring)('defers to the plain text for %s', (_, html) => {
    expect(convert(html)).toEqual(plain)
  })

  // Windows browsers hand over the clipboard's HTML format with its markers.
  const windowsClipboard = (html: string) =>
    `<html>\r\n<body>\r\n<!--StartFragment-->${html}<!--EndFragment-->\r\n</body>\r\n</html>`

  it.each(deferring)('defers to the plain text for %s, from a Windows clipboard', (_, html) => {
    expect(convert(windowsClipboard(html))).toEqual(plain)
  })
})

describe('convertClipboardHtml: outliner copies', () => {
  const html = '<h2>Notes</h2><p>See <code>if ((ready))</code></p><pre><code>m[[i]] = ((a1b2c3d4e))</code></pre>'

  it('defers to plain text carrying page or block references', () => {
    expect(convertClipboardHtml(html, 'Notes\nSee [[Page]]')).toEqual(plain)
    expect(convertClipboardHtml(html, 'Notes\n((z9y8x7w6v)) and more')).toEqual(plain)
    expect(convertClipboardHtml(html, 'ref ((123e4567-e89b-12d3-a456-426614174000))')).toEqual(plain)
  })

  it('reads balanced page aliases as the app\'s reference parser does', () => {
    expect(convert(html, 'See [[Book of [x]]]')).toEqual(plain)
  })

  it('reads uppercase UUIDs as block references, as the app does', () => {
    expect(convert(html, 'ref ((123E4567-E89B-12D3-A456-426614174000))')).toEqual(plain)
  })

  it('counts a reference used both in code and in prose as prose', () => {
    expect(convert('<p>See Page</p><pre><code>[[Page]]</code></pre>', 'See [[Page]]\nexample: [[Page]]')).toEqual(plain)
  })

  it('ignores reference-like syntax that is code, or not a block id', () => {
    const plainText = 'Notes\nSee if ((ready))\nm[[i]] = ((a1b2c3d4e))\ncall((x))'
    expect(convertClipboardHtml(html, plainText).kind).toBe('outline')
  })
})

describe('convertClipboardHtml: content', () => {
  it('keeps a <br> as a newline inside the block, but not in a heading', () => {
    expect(outline('<h2>Two<br>lines</h2><p>first<br>second</p>')).toEqual(['## Two lines', '  first\nsecond'])
  })

  it('escapes text that would otherwise read back as structure', () => {
    expect(outline('<h1>T</h1><p>- dash</p><p>1. num</p><p># hash</p><p>a<br>- b</p>')).toEqual([
      '# T',
      '  \\- dash',
      '  1\\. num',
      '  \\# hash',
      '  a\n\\- b',
    ])
  })

  it('drops images it cannot load later and unwraps links it cannot follow', () => {
    expect(outline(
      '<h1>T</h1><p><img src="data:image/png;base64,AAAA" alt="inline">' +
      '<img src="https://e.com/a.png" alt="kept" title="tip"> ' +
      '<a href="javascript:alert(1)">js</a> <a href="#top">top</a> <a href="mailto:a@b.c">mail</a></p>',
    )).toEqual(['# T', '  ![kept](https://e.com/a.png) js top [mail](mailto:a@b.c)'])
  })

  it('does not bold a Google Docs heading whose style is bold', () => {
    expect(outline(
      '<b style="font-weight:normal;" id="docs-internal-guid-1"><h2><span style="font-weight:700">Bold style</span></h2>' +
      '<p><span style="font-weight:700">emphasis</span></p></b>',
    )).toEqual(['## Bold style', '  **emphasis**'])
  })

  it('converts an html-only clipboard even when it is plain paragraphs', () => {
    expect(convert('<p>hello</p>', '')).toEqual({kind: 'inline', markdown: 'hello'})
    expect(convert('<p>a</p><p>b</p>', '')).toMatchObject({kind: 'outline', blocks: [{content: 'a'}, {content: 'b'}]})
  })

  it('keeps a task item\'s checkbox state, as a markdown-text paste does', () => {
    expect(outline('<ul><li><input type="checkbox" checked>done</li><li><input type="checkbox">open</li></ul>'))
      .toEqual(['[x] done', '[ ] open'])
  })

  it('keeps a lone heading or list item as a block, with its marker', () => {
    expect(outline('<h2>Title</h2>')).toEqual(['## Title'])
    expect(outline('<ol start="3"><li>third</li></ol>')).toEqual(['3. third'])
  })

  it('keeps a list item that is outside a list', () => {
    expect(outline('<h1>T</h1><li>x</li><b><li>y</li></b>')).toEqual(['# T', '  x', '  y'])
  })

  it('keeps a line break inside one block even with no other markup', () => {
    expect(outline('<p>first<br>second</p>')).toEqual(['first\nsecond'])
  })

  it('splits paragraphs at a double line break', () => {
    expect(outline('<p>one<br>&nbsp;<br>two<br>three</p>')).toEqual(['one', 'two\nthree'])
    expect(outline('<ul><li>item<br><br>more</li></ul>')).toEqual(['item', '  more'])
    // Nothing but paragraph breaks left: the plain text says the same.
    expect(convert('<p>one<br><br><br>two</p>')).toEqual(plain)
  })

  it('keeps a formatted paragraph with a line break as a block, not a caret insert', () => {
    expect(outline('<p><a href="https://e.com/">one</a><br>two</p>')).toEqual(['[one](https://e.com/)\ntwo'])
  })

  it('flattens a line break inside a table cell, which a GFM row cannot hold', () => {
    expect(outline('<table><tr><th>a</th></tr><tr><td>x<br>y</td></tr></table>')).toEqual(['| a   |\n| --- |\n| x y |'])
  })

  it('drops a table, quote or code block with nothing in it', () => {
    expect(outline('<h1>T</h1><table><thead></thead></table><table><tr><td> </td><td></td></tr><tr><td></td></tr></table>' +
      '<blockquote> </blockquote><pre><code></code></pre><p>end</p>')).toEqual(['# T', '  end'])
  })

  it('writes a table that a later text paste reads back as one block', () => {
    // Copying the block and pasting it again goes through the markdown parser.
    const [table] = outline('<table><tr><th>a|b</th><th>c</th></tr><tr><td>1</td><td>2</td></tr></table>')
    expect(table).toContain('a\\|b')
    expect(parseMarkdownToBlocks(table).map(block => block.content)).toEqual([table])
  })

  it('drops code-block chrome that sits beside the <code>', () => {
    expect(outline('<h1>T</h1><pre><span>javascript</span><button>Copy</button><code class="language-js">x = 1</code></pre>'))
      .toEqual(['# T', '  ```js\nx = 1\n```'])
  })

  it('keeps every line of a <pre> split across several <code>s', () => {
    expect(outline('<h1>T</h1><pre><code>a</code>\n<code>b</code></pre>')).toEqual(['# T', '  ```\na\nb\n```'])
  })

  it('normalizes non-breaking and zero-width spaces', () => {
    expect(outline('<h1>T</h1><p>a&nbsp;b\u200bc</p>')).toEqual(['# T', '  a bc'])
  })

  it('keeps continuation paragraphs of a list item as its children', () => {
    expect(outline('<ol start="3"><li><p>first</p><p>more</p></li><li>second</li></ol>'))
      .toEqual(['3. first', '  more', '4. second'])
  })

  it('nests an item that holds only a sub-list under the item before it', () => {
    expect(outline('<ul><li>a</li><li><ul><li>a1</li></ul></li><li>b</li></ul>'))
      .toEqual(['a', '  a1', 'b'])
  })

  it('keeps the items of a stray sub-list that has no item before it', () => {
    expect(outline('<ul><ul><li>deep</li></ul><li>b</li></ul>')).toEqual(['deep', 'b'])
  })

  it('keeps whitespace at the edges of inline markup outside it', () => {
    expect(outline('<h1>T</h1><p><b>Note: </b>text</p><p>a<em> word</em></p><p>Hello<b> </b>world</p>'))
      .toEqual(['# T', '  **Note:** text', '  a *word*', '  Hello world'])
  })

  it('unwraps markup and links left with nothing in them', () => {
    expect(outline('<h1>T</h1><p><i class="icon"></i> Done <b>x</b><s></s></p>')).toEqual(['# T', '  Done **x**'])
    // A heading's icon-only anchor link, as on GitHub.
    expect(outline(
      '<div><h2>Install</h2><a href="https://github.com/o/r#install"><svg><path/></svg></a></div><ul><li>npm i</li></ul>',
    )).toEqual(['## Install', '  npm i'])
  })

  it('unwraps markup nested in the same markup', () => {
    expect(outline('<h1>T</h1><p><del><a href="#x"><del>struck</del></a></del> <b>a <i><b>b</b></i></b></p>'))
      .toEqual(['# T', '  ~~struck~~ **a _b_**'])
  })

  it('joins marks of one kind left touching by a nested one it unwraps', () => {
    // `~~a~~~~b~~` would show the tildes in the middle.
    expect(outline('<h1>T</h1><p><i><del>a</del><i><del>b</del></i></i></p>')).toEqual(['# T', '  *~~ab~~*'])
  })

  it('escapes text left touching by what it drops, as one text', () => {
    // Escaped apart, `1` and `. Install` would read back as a list item.
    expect(outline('<h1>T</h1><p>1<img src="data:image/png;base64,AAAA">. Install</p><p>2<b></b>) Run</p>'))
      .toEqual(['# T', '  1\\. Install', '  2\\) Run'])
  })

  it('keeps a link whose code would read back as a link definition, as plain link text', () => {
    // As code, `` [`a]: b`](…) `` defines the label `` `a ``, and the block shows nothing.
    expect(convert('<a href="https://e.com/"><code>a]: b</code></a>')).toEqual({kind: 'inline', markdown: '[a\\]: b](https://e.com/)'})
    // Touching code spans are written as one, so `]:` can form across them.
    expect(convert('<a href="https://e.com/"><code>a]</code><code>: b</code></a>'))
      .toEqual({kind: 'inline', markdown: '[a\\]: b](https://e.com/)'})
  })

  it('drops empty code spans and joins touching ones, which markdown cannot spell', () => {
    expect(outline(
      '<h1>T</h1><p><code></code>x</p><p><code></code><code></code><img src="https://e.com/i.png" alt="i"></p>',
    )).toEqual(['# T', '  x', '  ![i](https://e.com/i.png)'])
    expect(outline('<h1>T</h1><p><code>a</code><code></code><code>b</code> c</p>')).toEqual(['# T', '  `ab` c'])
  })

  it('keeps the character beside emphasis or strikethrough that markdown has to spell as a reference', () => {
    // Bold opening or closing on punctuation can't touch a letter, so the letter is written `&#x…;`.
    expect(convert('<b>Done!</b>🎉')).toEqual({kind: 'inline', markdown: '**Done!**&#x1F389;'})
    // `a\\&#x62;*(c)*`, which reads back as `a\b` and an emphasized `(c)`.
    expect(convert('a\\b<i>(c)</i>')).toEqual({kind: 'inline', markdown: 'a\\\\&#x62;*(c)*'})
    // `\\&#x41;~~!~~`, which reads back as `\A` and a struck `!`.
    expect(convert('\\A<del>!</del>')).toEqual({kind: 'inline', markdown: '\\\\&#x41;~~!~~'})
  })

  it('lifts blocks out of the paragraph or inline markup that holds them', () => {
    // The converter reads a <summary> as a paragraph; READMEs put a heading in one.
    expect(outline('<details><summary><h2>Setup</h2></summary><p>Install it.</p></details>'))
      .toEqual(['## Setup', '  Install it.'])
    expect(outline('<h1>T</h1><b>Steps<ol><li>one</li><li>two</li></ol></b><b><p>x</p><p>y</p></b>'))
      .toEqual(['# T', '  **Steps**', '    1. one', '    2. two', '  x', '  y'])
    expect(outline('<h3>Setup<ul><li>npm i</li></ul></h3>')).toEqual(['### Setup', '  npm i'])
    // Splitting a link around a list, the converter puts the link inside it.
    expect(outline('<h1>T</h1><a href="https://e.com/">See<ul><li>x</li></ul></a>'))
      .toEqual(['# T', '  [See](https://e.com/)', '    x'])
    // An empty block left inside would take the escape off the text before it.
    expect(convert('<summary>-<ul></ul></summary>', '')).toEqual({kind: 'inline', markdown: '\\-'})
  })

  it('keeps text a list holds outside its items', () => {
    // The converter puts it in an item of its own, bare, where no block reads it.
    expect(outline('<h1>T</h1><ul><li>kept<ul>nested</ul></li></ul>')).toEqual(['# T', '  kept', '    nested'])
    expect(outline('<h1>T</h1><li>kept<ul>nested</ul></li>')).toEqual(['# T', '  kept', '    nested'])
    expect(outline('<h1>T</h1><ul><li>a</li><br><li>b</li></ul>')).toEqual(['# T', '  a', '  b'])
  })

  it('keeps items that are directly in a quote, or in a link in their list, as items', () => {
    expect(outline('<blockquote><li>a</li><li>b</li></blockquote>')).toEqual(['> - a\n> - b'])
    expect(outline('<blockquote><ol><a href="https://e.com/"><li>a</li><li>b</li></a></ol></blockquote>'))
      .toEqual(['> 1. - a\n>    - b'])
    expect(outline('<blockquote><li>a</li><p>x</p><li>b</li></blockquote>')).toEqual(['> - a\n>\n> x\n>\n> - b'])
  })

  it('keeps a table after a list in a quoted list item from continuing the list\'s text', () => {
    const table = '<table><tr><td>b</td></tr><tr><td>c</td></tr></table>'
    expect(outline(`<blockquote><ul><li><b><ul><li>a</li></ul>${table}</b></li></ul></blockquote>`))
      .toEqual(['> - - a\n>\n>   | b |\n>   | - |\n>   | c |'])
    expect(outline('<blockquote><ul><li>a<ul><li>b</li></ul></li></ul></blockquote>')).toEqual(['> - a\n>   - b'])
    // An item the page itself spaces out stays so.
    expect(outline('<blockquote><ul><li><p>a</p><ul><li>b</li></ul></li></ul></blockquote>')).toEqual(['> - a\n>\n>   - b'])
  })

  it('leaves an empty block out of a quote', () => {
    expect(outline('<blockquote><ol><li><ul></ul>a</li><li>b</li></ol></blockquote>')).toEqual(['> 1. a\n> 2. b'])
    // An empty item still counts, and a rule shows.
    expect(outline('<ol><li></li><li>b</li></ol>')).toEqual(['2. b'])
    expect(outline('<blockquote>a<hr>b</blockquote>')).toEqual(['> a\n>\n> ***\n>\n> b'])
  })

  it('makes no block of markup with no text in it', () => {
    expect(outline('<h1>T</h1><b><h2></h2></b><i><hr></i><h2><del><br></del></h2><p>end</p>'))
      .toEqual(['# T', '  end'])
  })

  it('reads non-breaking spaces as spaces before collapsing whitespace', () => {
    expect(outline('<h1>T</h1><p>One</p><p>&nbsp;</p><p>&nbsp;Two&nbsp;</p><p>three&nbsp;<br>four</p>'))
      .toEqual(['# T', '  One', '  Two', '  three\nfour'])
  })

  it('ignores HTML comments', () => {
    expect(outline('<h1>T</h1><p><b>x</b><!--[if !supportLists]-->y</p>')).toEqual(['# T', '  **x**y'])
  })

  it('flattens block content in a table cell onto its row, and keeps the caption', () => {
    expect(outline(
      '<table><caption>Scores</caption><tr><th><h3>Name</h3></th><th>Notes</th></tr>' +
      '<tr><td><p>first</p><p>second</p></td><td><ul><li>x</li><li>y</li></ul></td></tr></table>',
    )).toEqual(['Scores', '| Name         | Notes |\n| ------------ | ----- |\n| first second | x y   |'])
  })

  it('separates every block in a table cell from the text on both its sides', () => {
    const cell = (html: string) => outline(`<table><tr><th>${html}</th></tr><tr><td>z</td></tr></table>`)[0].split('\n')[0]
    expect(cell('Total<div>5 items</div>')).toBe('| Total 5 items |')
    expect(cell('<a href="https://e.com/">Name</a><ul><li>one</li><li>two</li></ul>more')).toBe('| [Name](https://e.com/) one two more |')
    expect(cell('a<section>b</section>c<div></div>d')).toBe('| a b c d |')
    expect(cell('a<table><tr><td>b</td><td>c</td></tr></table>d')).toBe('| a b c d |')
  })

  it('keeps an empty block between two texts as the boundary it draws', () => {
    for (const empty of ['<p></p>', '<div></div>', '<p><br></p>', '<section><div></div></section>', '<ul></ul>', '<dl></dl>']) {
      expect(outline(`<h1>T</h1>a${empty}b`), empty).toEqual(['# T', '  a', '  b'])
      expect(outline(`<h1>T</h1><b>a${empty}b</b>`), empty).toEqual(['# T', '  **a**', '  **b**'])
    }
    expect(outline('<h3><b>a<h3></h3>b</b></h3>')).toEqual(['### **a**', '### **b**'])
    // It is no item text of its own, which would cost the item its number.
    expect(outline('<ol><li><div></div>a</li></ol>')).toEqual(['1. a'])
    // Beside a block it separates nothing.
    expect(convert('<p>a</p><div></div><p>b</p>')).toEqual(plain)
    expect(convert('<p>a</p><ul></ul><p>b</p>')).toEqual(plain)
  })

  it('reads a <details> as a block', () => {
    expect(outline('<h1>T</h1>a<details>b</details>c')).toEqual(['# T', '  a', '  b', '  c'])
  })

  it('keeps the cells of a table inside a link or strikethrough, dropping the markup', () => {
    const table = '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>'
    const markdown = '| a | b |\n| - | - |\n| c | d |'
    expect(outline(`<a href="https://e.com/">${table}</a>`)).toEqual([markdown])
    expect(outline(`<del>${table}</del>`)).toEqual([markdown])
  })

  it('moves a line break at the edge of inline markup outside it', () => {
    expect(outline('<b>Title<br></b>text after')).toEqual(['**Title**\ntext after'])
    expect(outline('one<i><br>two</i>')).toEqual(['one\n*two*'])
    expect(convert('<a href="https://e.com/">w<br><br></a>')).toEqual({kind: 'inline', markdown: '[w](https://e.com/)'})
    expect(outline('<blockquote><b>a<br></b></blockquote>')).toEqual(['> **a**'])
    // Half of a paragraph break inside the markup, half after it.
    expect(outline('<b>a<br></b><br>b')).toEqual(['**a**', 'b'])
  })

  it('splits inline markup at a double line break inside it', () => {
    expect(outline('<i>one<br><br>two<br>three</i>')).toEqual(['*one*', '*two\nthree*'])
    expect(outline('<a href="https://e.com/">one <b>two<br><br>three</b></a>'))
      .toEqual(['[one **two**](https://e.com/)', '[**three**](https://e.com/)'])
    // A heading is one line, so its markup stays whole.
    expect(outline('<h2><a href="https://e.com/">one<br><br>two</a></h2>')).toEqual(['## [one  two](https://e.com/)'])
  })

  it('flattens line breaks in a heading or table inside a quote', () => {
    expect(outline('<blockquote><h2>a<br>b</h2></blockquote>')).toEqual(['> ## a b'])
    expect(outline('<blockquote><table><tr><th>a<br>b</th></tr><tr><td>c</td></tr></table></blockquote>'))
      .toEqual(['> | a b |\n> | --- |\n> | c   |'])
  })

  it('keeps a backslash before a pipe in a table cell\'s code, as plain text', () => {
    // GFM reads `\\|` in a row as a pipe, in code too.
    expect(outline('<table><tr><th><code>a\\|b</code></th></tr><tr><td><code>c|d</code></td></tr></table>'))
      .toEqual(['| a\\\\\\|b |\n| ------ |\n| `c\\|d` |'])
    expect(outline('<h2><code>a\\|b</code></h2>')).toEqual(['## `a\\|b`'])
  })

  it('escapes a heading\'s closing hash, which would read back as its closing marker', () => {
    expect(outline('<h2>foo #</h2>')).toEqual(['## foo \\#'])
    expect(outline('<h2>foo ##</h2>')).toEqual(['## foo \\##'])
    expect(outline('<h2>In C#</h2>')).toEqual(['## In C#'])
  })

  it('drops the space a dropped image leaves at the edge of a line', () => {
    const icon = '<img src="data:image/png;base64,AAAA">'
    expect(outline(`<h2>${icon} Title</h2><p>${icon} one<br>${icon} two</p>`)).toEqual(['## Title', '  one\ntwo'])
  })

  it('defers to the plain text rather than drop text the converter cannot read', () => {
    expect(convert('<h1>T</h1><p>Energy <math><mi>E</mi></math> is <b>famous</b></p>')).toEqual(plain)
  })

  it('drops embeds, icons and form controls, which the plain text leaves out too', () => {
    expect(outline(
      '<h1>T</h1><p>a<svg><text>label</text></svg> <input placeholder="Search"><select><option>A</option></select></p>' +
      '<iframe src="about:blank" title="Video player"></iframe>',
    )).toEqual(['# T', '  a'])
  })

  it('keeps line breaks that the source draws with a white-space style', () => {
    expect(outline('<h1>T</h1><div style="white-space: pre-wrap;">Line one\nLine two</div>'))
      .toEqual(['# T', '  Line one\nLine two'])
  })

  it('defers to a multi-line plain text that the html runs into one line', () => {
    expect(convert('<span style="display:block">First</span><span style="display:block"><b>Second</b></span>', 'First\nSecond'))
      .toEqual(plain)
  })

  it('pastes an emoji image as its character', () => {
    expect(convert('<p>Nice <img alt="👍" src="https://e.com/emoji/1f44d.svg"> <b>work</b></p>'))
      .toEqual({kind: 'inline', markdown: 'Nice 👍 **work**'})
  })

  it('keeps a blockquote as one block, which a later text paste reads back as one', () => {
    const [, quote] = outline('<h1>T</h1><blockquote><p>q1</p><p>q2</p></blockquote>')
    expect(quote).toBe('  > q1\n>\n> q2')
    expect(parseMarkdownToBlocks(quote.trim()).map(block => block.content)).toEqual([quote.trim()])
  })
})

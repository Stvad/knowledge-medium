/**
 * A block built from parts whose shown text is known posts exactly that text:
 * URLs and code as written, image addresses whole, and block markers
 * untouched. The expected post is assembled by the generator alongside the
 * markdown, never read back from it.
 *
 * Not generated: a `((word))` that is not a block id (the block shows it
 * literally; the publisher resolves it) and nested page names.
 *
 * This package is outside the root vitest run, so `pnpm fuzz` does not pick
 * the file up. Deep run, from the package directory:
 *
 *   FUZZ_TIME_MS=60000 ../../node_modules/.bin/vitest run \
 *     --config vitest.config.ts --testTimeout=600000 test/textProcessing.fuzz.test.ts
 */
import fc from 'fast-check'
import {describe, expect, it} from 'vitest'

import {fuzzParams, fuzzTestTimeout, isSmokeTier} from '../../../src/test/fuzz'
import {processBlockText} from '../src/textProcessing'

interface Part {
  md: string
  shows: string
  media: string[]
  kinds: string[]
}

const part = (kind: string, md: string, shows: string, media: string[] = []): Part =>
  ({md, shows, media, kinds: [kind]})

const joined = (parts: Part[], md: string, shows: string): Part => ({
  md: parts.map(p => p.md).join(md),
  shows: parts.map(p => p.shows).join(shows),
  media: parts.flatMap(p => p.media),
  kinds: parts.flatMap(p => p.kinds),
})

/** Parts side by side; one that shows nothing leaves no space behind. */
const spaced = (parts: Part[]): Part => ({
  ...joined(parts, ' ', ' '),
  shows: parts.map(p => p.shows).filter(Boolean).join(' '),
})

/** `inner` inside source that posts as `showBefore` and `showAfter`. */
const around = (inner: Part, before: string, after: string, showBefore = '', showAfter = ''): Part => ({
  ...inner,
  md: `${before}${inner.md}${after}`,
  shows: `${showBefore}${inner.shows}${showAfter}`,
})

const word = fc.constantFrom('alpha', 'beta', 'snake_case_name', 'x2', 'ok.', 'é')
  .map(w => part('word', w, w))

const urlPath = fc.array(
  fc.constantFrom('a', '__main__', '_x_', '**y**', 'Foo_(1)', 'b~c~d', 'q?k=1&m=2'),
  {minLength: 1, maxLength: 3},
).map(segments => segments.join('/'))
const url = urlPath.map(path => `https://e.com/${path}/end`)
const imageUrl = urlPath.map(path => `https://img.test/${path}.png`)
const title = fc.constantFrom('', ' "a title"', " 'it (1)'")

/** Text that is syntax everywhere but inside code. */
const codeToken = fc.constantFrom(
  '__init__', '**kwargs', 'a[i](x)', 'm[[1]]', '{{x}}', '#[[y]]', '![p](q)', '^^h^^', '~~s~~',
  'a  b', 'https://e.com/_z_', '((11111111-1111-4111-8111-111111111111))', 'a\\*b', '&amp;', '*',
)
const code = fc.array(codeToken, {minLength: 1, maxLength: 3}).map(tokens => tokens.join(' '))

const pageName = fc.array(fc.constantFrom('Deep', 'page', 'a_b', 'Book'), {minLength: 1, maxLength: 3})
  .map(words => ({name: words.join(' '), tag: `#${words.join('')}`}))

const pageForm = fc.constantFrom(
  ['wikilink', (name: string) => `[[${name}]]`] as const,
  ['hashtag link', (name: string) => `#[[${name}]]`] as const,
  ['page embed', (name: string) => `![[${name}]]`] as const,
  ['labelled page link', (name: string) => `[label]([[${name}]])`] as const,
)

/** A part on one line that needs no other block. */
const leaf: fc.Arbitrary<Part> = fc.oneof(
  {weight: 3, arbitrary: word},
  url.map(u => part('bare url', u, u)),
  code.map(c => part('code span', `\`${c}\``, c)),
  fc.tuple(imageUrl, title).map(([u, t]) => part('image', `![pic](${u}${t})`, '', [u])),
  fc.tuple(url, title).map(([u, t]) => part('link', `[some *label*](${u}${t})`, u)),
  fc.tuple(imageUrl, url).map(([i, u]) => part('linked image', `[![pic](${i})](${u})`, u, [i])),
  fc.tuple(pageName, pageForm)
    .map(([page, [kind, write]]) => part(kind, write(page.name), page.tag)),
  fc.oneof(
    fc.constantFrom('{{publish}}', '{{[[TODO]]}}', '{{`code`}}'),
    url.map(u => `{{[[video]]: ${u}}}`),
  ).map(md => part('button', md, '')),
  fc.constantFrom(['a\\*b', 'a*b'], ['\\_c\\_', '_c_'], ['\\[d]', '[d]'], ['e &amp; f', 'e & f'])
    .map(([md, shows]) => part('escape', md, shows)),
)

const marked = (inner: fc.Arbitrary<Part>): fc.Arbitrary<Part> =>
  fc.tuple(inner, fc.constantFrom('*', '_', '**', '__', '***', '~~', '^^'))
    .map(([p, mark]) => {
      const wrapped = around(p, mark, mark)
      return {...wrapped, kinds: [`${mark} mark`, ...p.kinds]}
    })

/** Emphasis needs something shown between its marks. */
const markable = leaf.filter(p => p.shows !== '' && !p.kinds.includes('bare url'))
const inlinePart = fc.oneof({weight: 4, arbitrary: leaf}, {weight: 1, arbitrary: marked(markable)})

const IDS = [
  'aaaaaaaa-1111-4111-8111-111111111111',
  'bbbbbbbb-2222-4222-8222-222222222222',
]

/** The ways to point at the block `id`, whose own content is `target`. */
const reference = (id: string, target: Part): fc.Arbitrary<Part> =>
  fc.constantFrom(
    ['block ref', `((${id}))`] as const,
    ['block embed', `!((${id}))`] as const,
    ['labelled ref', `[own *label*](((${id})))`] as const,
  ).map(([kind, md]) => kind === 'labelled ref'
    ? part(kind, md, 'own label')
    : {md, shows: target.shows, media: target.media, kinds: [kind, ...target.kinds]})

/** A line begins and ends with a word, so no part starts block syntax and a
 *  part that shows nothing leaves no space at an edge. */
const line = (middle: fc.Arbitrary<Part>): fc.Arbitrary<Part> =>
  fc.tuple(word, fc.array(middle, {maxLength: 4}), word)
    .map(([first, rest, last]) => spaced([first, ...rest, last]))

const blocks = (inline: fc.Arbitrary<Part>): fc.Arbitrary<Part> => {
  const text = line(inline)
  const paragraph = fc.tuple(
    text,
    fc.array(fc.tuple(fc.constantFrom('\n', '  \n', '\\\n'), text), {maxLength: 2}),
  ).map(([first, rest]) => rest.reduce((all, [br, next]) => joined([all, next], br, '\n'), first))
  const prefixed = (marker: string) => fc.array(text, {minLength: 1, maxLength: 3})
    .map(lines => joined(lines.map(l => around(l, marker, '', marker)), '\n', '\n'))
  const table = fc.tuple(text, text).map(([head, cell]) => {
    const row = (p: Part) => around(p, '| ', ' |', '| ', ' |')
    return joined([row(head), row(cell)], '\n|---|\n', '\n|---|\n')
  })
  const codeLines = fc.tuple(code, fc.array(fc.tuple(fc.constantFrom('', '  '), code), {maxLength: 2}))
    .map(([first, rest]) => [first, ...rest.map(([indent, c]) => indent + c)])
  const fenced = fc.tuple(codeLines, fc.constantFrom('', '> ', '- ')).map(([lines, marker]) => {
    const indent = marker === '- ' ? '  ' : marker
    const source = ['```js', ...lines, '```'].join(`\n${indent}`)
    return part('code block', `${marker}${source}`, `${marker}${lines.join(`\n${indent}`)}`)
  })
  const block = fc.oneof(
    {weight: 3, arbitrary: paragraph},
    text.map(t => around(t, '## ', ' ##', '## ', ' ##')),
    prefixed('- '),
    prefixed('> '),
    table,
    fenced,
  )
  return fc.array(block, {minLength: 1, maxLength: 4}).map(all => joined(all, '\n\n', '\n\n'))
}

/** A block and the two it may reference, the first of which may reference the
 *  second. */
const doc = line(inlinePart).chain(deepest => {
  const toDeepest = reference(IDS[1], deepest)
  return line(fc.oneof({weight: 3, arbitrary: inlinePart}, {weight: 1, arbitrary: toDeepest}))
    .chain(middle => {
      const toEither = fc.oneof(reference(IDS[0], middle), toDeepest)
      const inline = fc.oneof(
        {weight: 8, arbitrary: inlinePart},
        {weight: 2, arbitrary: toEither},
        {weight: 1, arbitrary: marked(toEither)},
      )
      return blocks(inline)
        .map(top => ({...top, targets: {[IDS[0]]: middle.md, [IDS[1]]: deepest.md}}))
    })
})

const repoOf = (targets: Record<string, string>) => ({
  block: (id: string) => ({load: async () => ({content: targets[id]})}),
})

describe('social post text', () => {
  it('is the text each part of the block shows', async () => {
    const reached = new Set<string>()
    await fc.assert(
      fc.asyncProperty(doc, async ({md, shows, media, kinds, targets}) => {
        kinds.forEach(kind => reached.add(kind))
        expect(await processBlockText(md, repoOf(targets))).toEqual({text: shows, mediaUrls: media})
      }),
      fuzzParams(150),
    )
    if (isSmokeTier()) {
      expect([...reached].sort()).toEqual([
        '* mark', '** mark', '*** mark', '^^ mark', '_ mark', '__ mark', '~~ mark',
        'bare url', 'block embed', 'block ref', 'button', 'code block', 'code span', 'escape',
        'hashtag link', 'image', 'labelled page link', 'labelled ref', 'link', 'linked image',
        'page embed', 'wikilink', 'word',
      ].sort())
    }
  }, fuzzTestTimeout())
})

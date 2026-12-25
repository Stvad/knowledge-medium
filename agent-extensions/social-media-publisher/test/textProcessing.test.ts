import {afterEach, describe, expect, it, vi} from 'vitest'

import {normalizeBlockMarkdownForHtml} from '../src/markdownHtml'
import {postToTwitter} from '../src/platforms'
import {processBlockText} from '../src/textProcessing'
import {withOptionalProxy} from '../src/url'

const repoWithRefs = (refs: Record<string, string>) => ({
  block: (id: string) => ({
    load: async () => {
      if (!(id in refs)) throw new Error(`missing ${id}`)
      return {content: refs[id]}
    },
  }),
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const stubBufferFetch = () => {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (String(body.query).includes('account { organizations')) {
      return Response.json({data: {account: {organizations: [{id: 'org1'}]}}})
    }
    if (String(body.query).includes('query GetChannels')) {
      return Response.json({data: {channels: [{id: 'channel1', name: 'X', service: 'twitter'}]}})
    }
    return Response.json({
      data: {
        createPost: {
          post: {
            id: 'post1',
            status: 'sent',
            externalLink: 'https://twitter.test/post1',
          },
        },
      },
    })
  })
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
  return fetchMock
}

describe('social publisher text preprocessing', () => {
  it('prepares block text for platform character counts and posting', async () => {
    const repo = repoWithRefs({
      abc123: 'Referenced [[Deep Page]]',
    })

    const result = await processBlockText(
      'Before ![pic](https://img.test/a.jpg) ((abc123)) [Alias](https://example.com) #[[Hash Tag]] [[Page Name]] **bold** __italic__ ^^mark^^ ~~gone~~ `code` {{publish}}',
      repo,
    )

    expect(result).toEqual({
      text: 'Before Referenced #DeepPage https://example.com #HashTag #PageName bold italic mark gone code',
      mediaUrls: ['https://img.test/a.jpg'],
    })
  })

  it('drops missing block refs without leaving double spaces', async () => {
    const result = await processBlockText('hello ((missing1)) world', repoWithRefs({}))

    expect(result.text).toBe('hello world')
  })
})

describe('posted text is what the block shows', () => {
  const ID = '11111111-1111-4111-8111-111111111111'
  const post = (markdown: string) =>
    processBlockText(markdown, repoWithRefs({[ID]: 'Target text'}))

  it.each([
    ['see https://docs.python.org/3/library/__main__.html ok', 'see https://docs.python.org/3/library/__main__.html ok'],
    ['call `__init__` first', 'call __init__ first'],
    ['use `**kwargs`, `a[i](x)`, `m[[1]]` and `{{x}}`', 'use **kwargs, a[i](x), m[[1]] and {{x}}'],
    ['```js\nconst a  = `__x__`\n```', 'const a  = `__x__`'],
    ['> ```\n> a\n>   b\n> ```', '> a\n>   b'],
    ['*emph* _also_ ***both***', 'emph also both'],
    [`[label](((${ID})))`, 'label'],
    [`!((${ID}))`, 'Target text'],
    ['![[Page Name]] x', '#PageName x'],
    ['a\\*b', 'a*b'],
    ['line one  \nline two', 'line one\nline two'],
    ['[w](https://en.wikipedia.org/wiki/Foo_(bar)) x', 'https://en.wikipedia.org/wiki/Foo_(bar) x'],
    ['{{[[video]]: https://youtu.be/x}} cap', 'cap'],
    ['## A *title* ##', '## A title ##'],
    ['- *one*\n- two\n\n| `a` | **b** |\n|---|---|\n| c | d |', '- one\n- two\n\n| a | b |\n|---|---|\n| c | d |'],
    ['> <a\n> href="x">', '> <a\n> href="x">'],
    ['[label]() x', 'label x'],
    [`[](((${ID})))`, 'Target text'],
    ['![x]() y', 'y'],
    ['Title\n=====', 'Title\n====='],
    ['\uFEFFab *c*', 'ab c'],
    ['| a |  |\n|---|---|\n|  |  |', '| a |  |\n|---|---|\n|  |  |'],
    ['| a | b |\n|---|---|\n| c | *d* \\|', '| a | b |\n|---|---|\n| c | d |'],
  ])('posts %j', async (markdown, text) => {
    expect((await post(markdown)).text).toBe(text)
  })

  it.each([
    ['![pic](https://e.com/Foo_(1).png) cap', 'https://e.com/Foo_(1).png'],
    ['![pic](https://e.com/a.png "title") cap', 'https://e.com/a.png'],
    ['[![pic](https://e.com/a.png)](https://e.com) cap', 'https://e.com/a.png'],
  ])('attaches the whole image address of %j', async (markdown, url) => {
    const result = await post(markdown)

    expect(result.mediaUrls).toEqual([url])
    expect(result.text).not.toContain('png')
  })

  it('attaches nothing for an image without an address', async () => {
    expect((await post('![x]() y')).mediaUrls).toEqual([])
  })

  it('renders a referenced block the same way, images and nested refs included', async () => {
    const OTHER = '22222222-2222-4222-8222-222222222222'
    const refs = repoWithRefs({
      [ID]: `![a](https://e.com/a.png) *see* ((${OTHER}))`,
      [OTHER]: `\`__x__\` and back ((${ID}))`,
    })
    // Following the cycle never yields to the test timeout, so it is cut off
    // here to fail instead of hanging.
    let loads = 0
    const repo = {block: (id: string) => refs.block(++loads > 10 ? 'none' : id)}

    expect(await processBlockText(`((${ID}))`, repo)).toEqual({
      text: 'see __x__ and back',
      mediaUrls: ['https://e.com/a.png'],
    })
  })

  it('stops expanding references in blocks that keep holding more of them', async () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    let loads = 0
    const repo = {
      block: (ref: string) => ({
        load: async () => {
          // Each block shows the next one twice, so the last is shown 2^40 times.
          if (++loads > 5_000) throw new Error('expands without a bound')
          const next = Number(ref.slice(-12)) + 1
          return {content: next > 40 ? 'end' : `((${id(next)})) ((${id(next)}))`}
        },
      }),
    }

    const {text} = await processBlockText(`((${id(1)}))`, repo)

    expect(loads).toBeLessThan(5_000)
    // What is not expanded stays readable as a reference.
    expect(text).toMatch(/\(\([\w-]+\)\)/)
  })
})

describe('LessWrong markdown normalization', () => {
  it('keeps markdown while resolving Knowledge Medium-only references', async () => {
    const repo = repoWithRefs({
      abc123: '**nested**',
    })

    const normalized = await normalizeBlockMarkdownForHtml(
      '[[Page Name]] ((abc123)) {{button}} #[[Tag Name]]',
      repo,
    )

    expect(normalized).toBe('Page Name **nested**  Tag Name')
  })
})

describe('optional CORS proxy URL handling', () => {
  it('prefixes requests only when a proxy is configured', () => {
    expect(withOptionalProxy('https://api.example/path', '')).toBe('https://api.example/path')
    expect(withOptionalProxy('https://api.example/path', 'https://proxy.example/')).toBe(
      'https://proxy.example/https://api.example/path',
    )
  })
})

describe('Twitter publishing', () => {
  it('sends Buffer image assets in the list shape expected by createPost', async () => {
    const fetchMock = stubBufferFetch()

    const result = await postToTwitter(
      [
        {
          id: 'first',
          raw: 'first',
          text: 'first',
          mediaUrls: ['https://images.test/first.jpg'],
        },
        {
          id: 'second',
          raw: 'second',
          text: 'second',
          mediaUrls: [],
        },
      ],
      {
        bufferToken: 'buffer-token-for-assets-test',
        blueskyHandle: '',
        blueskyAppPassword: null,
        lesswrongToken: null,
        corsProxyUrl: '',
      },
    )

    expect(result).toEqual({
      platform: 'twitter',
      success: true,
      url: 'https://twitter.test/post1',
    })

    const createPostRequest = fetchMock.mock.calls.at(-1)?.[1] as RequestInit
    const createPostBody = JSON.parse(String(createPostRequest.body))
    expect(createPostBody.variables.input.assets).toEqual([
      {
        image: {
          url: 'https://images.test/first.jpg',
          metadata: {altText: 'Image from Knowledge Medium'},
        },
      },
    ])
    expect(createPostBody.variables.input.metadata.twitter.thread).toEqual([
      {
        text: 'first',
        assets: [
          {
            image: {
              url: 'https://images.test/first.jpg',
              metadata: {altText: 'Image from Knowledge Medium'},
            },
          },
        ],
      },
      {text: 'second', assets: []},
    ])
  })

  it('sends an empty Buffer asset list for a text-only post', async () => {
    const fetchMock = stubBufferFetch()

    await postToTwitter(
      [
        {
          id: 'only',
          raw: 'only text',
          text: 'only text',
          mediaUrls: [],
        },
      ],
      {
        bufferToken: 'buffer-token-for-empty-assets-test',
        blueskyHandle: '',
        blueskyAppPassword: null,
        lesswrongToken: null,
        corsProxyUrl: '',
      },
    )

    const createPostRequest = fetchMock.mock.calls.at(-1)?.[1] as RequestInit
    const createPostBody = JSON.parse(String(createPostRequest.body))
    expect(createPostBody.variables.input.assets).toEqual([])
    expect(createPostBody.variables.input.metadata).toBeUndefined()
  })
})

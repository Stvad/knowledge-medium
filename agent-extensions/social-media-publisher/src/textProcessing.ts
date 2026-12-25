import {remarkBlockrefs} from '@/plugins/references/markdown/blockrefs/remark-blockrefs.js'
import {remarkWikilinks} from '@/plugins/references/markdown/wikilinks/remark-wikilinks.js'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import {unified} from 'unified'

import type {PostBlock, ProcessedBlock} from './types'

export const BLOCK_REF_REGEX = /\(\(([\w\d-]{6,64})\)\)/g
export const PAGE_REF_REGEX = /\[\[([^\]]+)\]\]/g
export const HASHTAG_PAGE_REF_REGEX = /#\[\[([^\]]+)\]\]/g
export const BUTTON_REGEX = /\{\{[^}]*\}\}/g
const HIGHLIGHT_REGEX = /\^\^(.+?)\^\^/g

export const replaceAsync = async (
  input: string,
  regex: RegExp,
  replacer: (...args: any[]) => Promise<string>,
): Promise<string> => {
  const matches = Array.from(input.matchAll(regex))
  if (matches.length === 0) return input
  const replacements = await Promise.all(matches.map(match => replacer(...match)))
  let offset = 0
  let result = input
  matches.forEach((match, index) => {
    const start = (match.index ?? 0) + offset
    const end = start + match[0].length
    result = `${result.slice(0, start)}${replacements[index]}${result.slice(end)}`
    offset += replacements[index].length - match[0].length
  })
  return result
}

export const resolveBlockReference = async (repo: any, id: string): Promise<string> => {
  try {
    const data = await repo.block(id).load()
    return data?.content ?? ''
  } catch {
    return ''
  }
}

/** The parser a block is rendered with, so that a post reads as the block does. */
const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkWikilinks)
  .use(remarkBlockrefs)

interface MarkdownNode {
  type: string
  value?: string
  url?: string
  children?: MarkdownNode[]
  position?: {start: {offset?: number}, end: {offset?: number}}
  data?: {hProperties?: {alias?: string, blockId?: string, aliased?: boolean}}
}

/** A node whose source is replaced by what it shows. Source outside these
 *  (list and quote markers, heading hashes, table pipes) posts as written. */
interface Region {
  node: MarkdownNode
  start: number
  end: number
}

/** What a heading's and a table cell's own source holds around their text. */
const BLOCK_MARKERS: Record<string, [before: RegExp, after: RegExp]> = {
  heading: [/^(#{1,6}(\s+|$))?/, /(\n[ \t>]*(=+|-+)|[ \t]+#+)?[ \t]*$/],
  tableCell: [/^\|?[ \t]*/, /[ \t]*((?<!\\)\|)?[ \t]*$/],
  paragraph: [/^/, /$/],
}

/** Must run on the tree as parsed: nodes the reference plugins build carry no
 *  position. */
const findRegions = (node: MarkdownNode, source: string): Region[] => {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (start !== undefined && end !== undefined) {
    if (node.type === 'code') return [{node, start, end}]
    const markers = BLOCK_MARKERS[node.type]
    if (markers) {
      if (!node.children?.length) return []
      const own = source.slice(start, end)
      return [{
        node,
        start: start + markers[0].exec(own)![0].length,
        end: end - markers[1].exec(own)![0].length,
      }]
    }
  }
  return (node.children ?? []).flatMap(child => findRegions(child, source))
}

/** References one post may expand. References nest, so without a total a few
 *  blocks that each hold the next one twice take exponential time; past it a
 *  reference posts as written. */
const MAX_EXPANSIONS = 500

/** What a post's references share, however deep they nest. */
interface Expansion {
  repo: any
  left: number
}

const renderRegion = async (
  {node, start, end}: Region,
  source: string,
  expansion: Expansion,
  mediaUrls: string[],
  ancestors: ReadonlySet<string>,
): Promise<string> => {
  // Text that must post exactly as written is held out of the prose rewrites
  // behind a NUL-delimited index; parsed markdown never contains a NUL.
  const kept: string[] = []
  const keep = (text: string): string => text && `\0${kept.push(text) - 1}\0`

  const reference = async (id: string): Promise<string> => {
    if (ancestors.has(id)) return ''
    if (expansion.left <= 0) return keep(`((${id}))`)
    expansion.left--
    const target = await processContent(
      await resolveBlockReference(expansion.repo, id), expansion, new Set([...ancestors, id]))
    mediaUrls.push(...target.mediaUrls)
    return keep(target.text)
  }

  const renderChildren = async (children: MarkdownNode[]): Promise<string> => {
    let out = ''
    for (const child of children) {
      const shown = await render(child)
      // `#[[Page]]` is one hashtag, not two hashes.
      if ((child.type === 'wikilink' || child.type === 'pageembed') && out.endsWith('#')) {
        kept[kept.length - 1] = kept[kept.length - 1].replace(/^#/, '')
      }
      out += shown
    }
    return out
  }

  const render = async (node: MarkdownNode): Promise<string> => {
    const {alias, blockId, aliased} = node.data?.hProperties ?? {}
    switch (node.type) {
      case 'paragraph':
      case 'heading':
      case 'tableCell':
      case 'emphasis':
      case 'strong':
      case 'delete':
        return renderChildren(node.children!)
      case 'text':
        // Ids the app's grammar does not read as references still resolve.
        return replaceAsync(node.value!, BLOCK_REF_REGEX, async (_match, id) => reference(id))
      case 'code':
      case 'inlineCode':
      case 'html':
        return keep(node.value!)
      case 'break':
        return '\n'
      case 'image':
        if (node.url) mediaUrls.push(node.url)
        return ''
      case 'link': {
        const [label] = node.children!
        const written = label?.value
        if (written && [written, `http://${written}`, `mailto:${written}`].includes(node.url!)) {
          // An autolink runs to the next space, taking a button's closing
          // braces with it.
          const [, address, braces] = /^(.*?)(\}*)$/s.exec(written)!
          return keep(address) + braces
        }
        const shown = await renderChildren(node.children!)
        return node.url ? keep(node.url) : shown
      }
      case 'wikilink':
      case 'pageembed':
        return keep(`[[${alias}]]`.replace(PAGE_REF_REGEX, (_match, name) =>
          `#${String(name).replace(/\s+/g, '')}`))
      case 'blockref':
      case 'blockembed':
        return aliased && node.children!.length
          ? renderChildren(node.children!)
          : reference(blockId!)
      default:
        return keep(source.slice(node.position?.start.offset, node.position?.end.offset))
    }
  }

  const prose = (await render(node))
    .replace(BUTTON_REGEX, '')
    .replace(HIGHLIGHT_REGEX, '$1')
    .replace(/  +/g, ' ')
  const indent = source.slice(source.lastIndexOf('\n', start - 1) + 1, start)
    .replace(/[^>\t ]/g, ' ')
  return prose
    .replace(/\0(\d+)\0/g, (_match, index) => kept[Number(index)])
    .replaceAll('\n', `\n${indent}`)
}

const processContent = async (
  raw: string,
  expansion: Expansion,
  ancestors: ReadonlySet<string>,
): Promise<Omit<ProcessedBlock, 'id' | 'raw'>> => {
  // The parser's offsets do not count a byte-order mark.
  const source = raw.replace(/^\uFEFF/, '')
  const tree = markdown.parse(source)
  const regions = findRegions(tree as MarkdownNode, source)
  await markdown.run(tree, source)

  const mediaUrls: string[] = []
  let text = ''
  let copied = 0
  for (const region of regions) {
    text += source.slice(copied, region.start)
    text += await renderRegion(region, source, expansion, mediaUrls, ancestors)
    copied = region.end
  }
  text += source.slice(copied)

  return {text: text.trim(), mediaUrls}
}

export const processBlockText = (
  raw: string,
  repo: any,
): Promise<Omit<ProcessedBlock, 'id' | 'raw'>> =>
  processContent(raw, {repo, left: MAX_EXPANSIONS}, new Set())

export const processBlocks = async (
  blocks: PostBlock[],
  repo: any,
): Promise<ProcessedBlock[]> =>
  Promise.all(blocks.map(async block => ({
    id: block.id,
    raw: block.content,
    ...(await processBlockText(block.content, repo)),
  })))

export const readChildBlocks = async (repo: any, blockId: string): Promise<PostBlock[]> => {
  const block = repo.block(blockId)
  await block.load()
  const children = await repo.query.children({id: blockId, propertyChildren: 'none'}).load()
  return children.map((child: {id: string; content: string}) => ({
    id: child.id,
    content: child.content ?? '',
  }))
}

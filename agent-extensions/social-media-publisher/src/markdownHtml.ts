import type {PostBlock} from './types'
import {
  BUTTON_REGEX,
  HASHTAG_PAGE_REF_REGEX,
  PAGE_REF_REGEX,
} from './textProcessing'

export const normalizeBlockMarkdownForHtml = (content: string): string =>
  content
    .replace(BUTTON_REGEX, '')
    .replace(HASHTAG_PAGE_REF_REGEX, (_match, pageName) => String(pageName))
    .replace(PAGE_REF_REGEX, (_match, pageName) => String(pageName))
    .trim()

const blockToHtml = async (content: string): Promise<string> => {
  const markdown = normalizeBlockMarkdownForHtml(content)
  if (!markdown) return ''
  const {renderMarkdownHtml} = await import('@/markdown/renderMarkdownHtml.js')
  return renderMarkdownHtml(markdown, {mode: 'external'})
}

export const blocksToHtml = async (blocks: PostBlock[]): Promise<string> =>
  (await Promise.all(blocks.map(block => blockToHtml(block.content)))).filter(Boolean).join('\n')

/** The text and address of every image in posted HTML. */
export const htmlImages = (html: string): Array<{alt: string; src: string}> =>
  Array.from(new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img'), image => ({
    alt: image.getAttribute('alt') ?? '',
    src: image.getAttribute('src') ?? '',
  }))

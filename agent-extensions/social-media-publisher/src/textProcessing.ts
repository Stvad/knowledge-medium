import type {PostBlock, ProcessedBlock} from './types'

export const BLOCK_REF_REGEX = /\(\(([\w\d-]{6,64})\)\)/g
export const PAGE_REF_REGEX = /\[\[([^\]]+)\]\]/g
export const HASHTAG_PAGE_REF_REGEX = /#\[\[([^\]]+)\]\]/g
export const IMAGE_REGEX = /!\[[^\]]*\]\(([^\s)]*)\)/g
export const ALIAS_REGEX = /\[([^\]]*)\]\(([^)]+)\)/g
export const BUTTON_REGEX = /\{\{[^}]*\}\}/g
export const BOLD_REGEX = /\*\*(.+?)\*\*/g
export const ITALIC_REGEX = /__(.+?)__/g
export const HIGHLIGHT_REGEX = /\^\^(.+?)\^\^/g
export const STRIKETHROUGH_REGEX = /~~(.+?)~~/g
export const INLINE_CODE_REGEX = /`([^`]+)`/g

/** The text a stored block contributes to a post, with its block references
 *  already replaced. */
export const processBlockText = (content: string): Omit<ProcessedBlock, 'id' | 'raw'> => {
  const mediaUrls: string[] = []

  let text = content.replace(IMAGE_REGEX, (_match, url) => {
    mediaUrls.push(url)
    return ''
  })

  text = text.replace(ALIAS_REGEX, '$2')
  text = text.replace(HASHTAG_PAGE_REF_REGEX, (_match, pageName) =>
    `#${String(pageName).replace(/\s+/g, '')}`)
  text = text.replace(PAGE_REF_REGEX, (_match, pageName) =>
    `#${String(pageName).replace(/\s+/g, '')}`)
  text = text.replace(BOLD_REGEX, '$1')
  text = text.replace(ITALIC_REGEX, '$1')
  text = text.replace(HIGHLIGHT_REGEX, '$1')
  text = text.replace(STRIKETHROUGH_REGEX, '$1')
  text = text.replace(INLINE_CODE_REGEX, '$1')
  text = text.replace(BUTTON_REGEX, '')
  text = text.replace(/  +/g, ' ').trim()

  return {text, mediaUrls}
}

export const processBlocks = (blocks: PostBlock[]): ProcessedBlock[] =>
  blocks.map(block => ({
    id: block.id,
    raw: block.content,
    ...processBlockText(block.content),
  }))

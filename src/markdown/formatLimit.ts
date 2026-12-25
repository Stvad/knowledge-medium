/** The longest content, in characters, that is parsed as markdown without the
 *  user asking. Parsing is quadratic in runs of `]`, `*` or `[`, and any member
 *  can write a block another member's page renders, so longer content shows as
 *  plain text. Checked before any parse of synced block content that rendering
 *  or reading a page starts; an export the user asks for is not capped. */
export const MAX_FORMATTED_LENGTH = 16_384

export const isTooLongToFormat = (content: string): boolean => content.length > MAX_FORMATTED_LENGTH

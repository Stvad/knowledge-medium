/** Whether the text before a link opens a `[display](` whose display has no
 *  brackets, the only display the index and the rewriter take as a label. */
export const opensPlainDisplay = (before: string): boolean => /\[[^[\]\n]*\]\($/.test(before)

/** Whether a rename of `[[alias]]` to `text` must put a space before the link's
 *  `(`. In `…]([[a b]])` markdown sees no link, because the destination has a
 *  space in it; a text without one would turn both halves into a single link. */
export const mustPartFromDisplay = (
  {before, alias, after, text}: {before: string; alias: string; after: string; text: string},
): boolean =>
  before.endsWith('](') && after.startsWith(')') && !opensPlainDisplay(before)
  && /\s/.test(alias) && !/\s/.test(text)

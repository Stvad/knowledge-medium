import { createContext } from 'react'

/** How many references and embeds may mount inside one another. A reference
 *  this deep renders as a link: each level multiplies the mounted blocks by
 *  the references a block holds, so a few small blocks could freeze the tab. */
export const MAX_NESTED_REFERENCES = 4

export const BlockRefAncestorsContext = createContext<ReadonlySet<string>>(new Set())

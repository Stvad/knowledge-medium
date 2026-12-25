import { createContext } from 'react'

/** How many references and embeds may mount inside one another; the next one
 *  renders as a link. It ends a runaway chain, whose mounted blocks multiply at
 *  every level. It is no defence against a crafted page: blocks that each hold
 *  many references stall the tab well within it. */
export const MAX_NESTED_REFERENCES = 8

export const BlockRefAncestorsContext = createContext<ReadonlySet<string>>(new Set())

import { Fragment, ReactNode, useState } from 'react'
import { BlockRendererProps } from '@/types.js'
import Markdown from 'react-markdown'
import type { Components } from 'react-markdown'
import { useBlockContext } from '@/context/block.js'
import type { Block } from '@/data/block'
import { useHandle } from '@/hooks/block.js'
import { Button } from '@/components/ui/button.js'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import { markdownExtensionsFacet, type MarkdownRenderData } from '@/markdown/extensions.js'
import { isTooLongToFormat } from '@/markdown/formatLimit.js'
import { MarkdownSourceContext, useMarkdownInput } from '@/markdown/context.js'
import { rehypeDrawSourceLines } from '@/markdown/sourceLines.js'
import { BlockReadText } from './BlockReadText.js'

// Force the inner Markdown render to stay inline — block-level elements
// (paragraph, lists, headings) inside an inline span would break flow with
// the surrounding text. The block-level paragraph wrapper collapses to a
// fragment; its children still get the configured remark/components
// treatment. (Previously hand-rolled inside `BlockRef`; centralised here so
// the unified raw-content path shares one inline-markdown definition.)
const inlineComponents: Components = {
  p: ({children}: {children?: ReactNode}) => <Fragment>{children}</Fragment>,
}

/** Says why the text after it is unformatted. `onFormat` is absent on an inline
 *  surface: it can sit inside a link, which must hold no button. */
const UnformattedNotice = ({onFormat}: {onFormat?: () => void}) => {
  const notice = 'Long text, shown without formatting.'
  if (!onFormat) return <span className="text-xs text-muted-foreground">{notice} </span>
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" data-block-interaction="ignore">
      {notice}
      <Button type="button" variant="outline" size="sm" className="h-6 px-2" onClick={onFormat}>Format</Button>
    </div>
  )
}

/** The long text the user asked to see formatted, per block for this page: the
 *  editor replaces this component on every visit. The text itself, so a later
 *  edit by anyone is not parsed on the strength of that request. */
const formattedOnRequest = new WeakMap<Block, string>()

interface MarkdownContentRendererProps extends BlockRendererProps {
  contentTransform?: (content: string) => string
  containerClassName?: string
  containerElement?: 'div' | 'span'
}

export function MarkdownContentRenderer({
  block,
  contentTransform,
  containerClassName,
  containerElement,
}: MarkdownContentRendererProps) {
  const renderData = useHandle(block, {
    // Return type pinned to MarkdownRenderData so this selector and the
    // context field it feeds can't drift apart — add a field there and TS
    // flags this site.
    selector: (doc): MarkdownRenderData | undefined => doc
      ? {
        content: doc.content,
        references: doc.references,
        workspaceId: doc.workspaceId,
      }
      : undefined,
  })
  const blockContext = useBlockContext()
  const input = useMarkdownInput()
  const runtime = useAppRuntime()
  const [formatAnyway, setFormatAnyway] = useState(() => formattedOnRequest.get(block))
  if (!renderData) return null

  // Inline flow is a property of the rendering surface, not a synthetic flag:
  // the same read content renders as a block by default and INLINE inside a
  // reference (`isReference`), where it sits in the surrounding text as a
  // citation. Inline implies a `span` container (a `div` can't sit in inline
  // flow) + collapsing the block-level paragraph wrapper to a fragment. An
  // explicit `containerElement`/`containerClassName` (e.g. the breadcrumb
  // preview) still wins.
  const inline = blockContext.isReference === true
  const Container = containerElement ?? (inline ? 'span' : 'div')
  // Marks rendered markdown, and says which kind of surface it is: the list
  // styling keyed on these classes is off by default and turned on per
  // surface, so an inline one must ANNOUNCE itself rather than merely omit
  // the marker — a reference's span sits inside a block surface, and a
  // descendant selector would still match through that outer ancestor. The
  // span container IS the inline contract (a `div` can't sit in inline flow),
  // so it covers the reference path and a caller that asks for one outright.
  const spanContainer = Container === 'span'
  const className = spanContainer ? 'markdown-content markdown-content-inline' : 'markdown-content'

  const content = contentTransform ? contentTransform(renderData.content) : renderData.content
  const layoutClassName = containerClassName ?? (inline ? '' : undefined)

  if (isTooLongToFormat(content) && content !== formatAnyway) {
    return (
      <BlockReadText block={block} as={Container} className={className} layoutClassName={layoutClassName}>
        <UnformattedNotice onFormat={spanContainer ? undefined : () => {
          formattedOnRequest.set(block, content)
          setFormatAnyway(content)
        }}/>
        {content}
      </BlockReadText>
    )
  }

  const resolveMarkdownConfig = runtime.read(markdownExtensionsFacet)
  // Pass the reactive `renderData` as `data` so the (React-Compiler-memoized)
  // resolver recomputes when the snapshot changes. Reading mutable state via
  // `block.peek()` inside an extension would be captured once and never
  // refreshed — see the `data` doc on MarkdownRenderContext.
  const markdownConfig = resolveMarkdownConfig({block, blockContext, input, data: renderData})
  // Last, after every extension's: see `rehypeDrawSourceLines` on the order.
  const rehypePlugins = spanContainer
    ? markdownConfig.rehypePlugins
    : [...markdownConfig.rehypePlugins, rehypeDrawSourceLines]
  const components = inline
    ? {...markdownConfig.components, ...inlineComponents}
    : markdownConfig.components

  return (
    <BlockReadText block={block} as={Container} className={className} layoutClassName={layoutClassName}>
      <MarkdownSourceContext value={{block, workspaceId: renderData.workspaceId}}>
        <Markdown
          remarkPlugins={markdownConfig.remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={components}
        >
          {content}
        </Markdown>
      </MarkdownSourceContext>
    </BlockReadText>
  )
}

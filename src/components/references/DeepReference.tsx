import type { Block } from '@/data/block'
import { useHandle } from '@/hooks/block'
import { firstLine, truncate } from '@/utils/string.js'
import { ReferenceLink } from './ReferenceLink'
import { shortBlockRef } from './shortBlockRef'

/** A reference or embed nested past `MAX_NESTED_REFERENCES`: a link showing the
 *  start of the target's text as written, which mounts and parses nothing. */
export function DeepReference({target}: {target: Block}) {
  const excerpt = useHandle(target, {selector: data => truncate(firstLine(data?.content ?? ''), 80)})
  return <ReferenceLink block={target}>{excerpt || shortBlockRef(target.id)}</ReferenceLink>
}

import type { Repo } from '@/data/repo'
import type { AnyPropertySchema, BlockData } from '@/data/api'
import { decodeRefId, decodeRefListIds, isRefCodec, isRefListCodec, memberCodecOf } from '@/data/api/codecs.js'
import { aliasesProp, typesProp } from '@/data/properties.js'
import { refTargetValuePropertiesFacet } from '@/data/facets.js'
import { TARGET_PROPERTY_NAME_RE } from '@knowledge-medium/agent-cli/protocol'
import { isPropertyPanelHiddenProperty } from '@/components/propertyPanel/visibility.js'
import { boundDisplayId, idMark } from './displayIds.ts'
import { boundLabels, charBoundary, clipLine, ellipsize, firstAliasSql, formatCount, oneLine, textHeadSql } from './text.ts'

/** One ref of a ref property, as JSON gives it. Target values are display
 *  strings, formatted and bounded like a property line's `value`. */
export interface RefEntry {
  /** The target id, exactly as stored. */
  id: string
  /** The value the target stands for — a daily note's day — when its type
   *  contributes one (`refTargetValuePropertiesFacet`) and it holds it. Absent
   *  for any other target, a deleted one, or one in another workspace. */
  value?: string
  /** The requested `targetProperties` the target holds; absent when it holds none. */
  properties?: Record<string, string>
}

export interface PropertyLine {
  name: string
  /** One-line display form: refs as `[[Title]] ^id`, dates as ISO, lists
   *  joined, structured values summarized. */
  value: string
  /** A ref property's refs, for the ones it titles (the first
   *  {@link MAX_REFS}, whether or not `value` had room to name them). The
   *  display form bounds ids; this does not. */
  refs?: RefEntry[]
}

export interface TargetPropertiesParam {
  /** Properties read off each ref's target into `RefEntry.properties`. */
  targetProperties?: readonly string[]
}

export interface PropertyView {
  /** At most {@link MAX_PROPERTIES}; `omitted` counts the rest. */
  visible: PropertyLine[]
  omitted: number
  /** Names the property panel hides (system, UI-state, declared hidden),
   *  bounded by {@link boundLabels}. */
  hidden: string[]
}

export type PropertyDetail = 'brief' | 'full'

/** Shown inline on an outline line before the rest collapse to `+N props`. */
export const BRIEF_PROPERTY_COUNT = 3
const BRIEF_VALUE_CHARS = 40
const FULL_VALUE_CHARS = 300
/** Names are user data too: an importer can write arbitrarily long ones. */
export const NAME_CHARS = 80
/** A property bag is bounded like content: an importer can write hundreds. */
const MAX_PROPERTIES = 50
const MAX_HIDDEN_NAMES = 20
const MAX_TYPES = 10
/** Refs titled and shown per property; a refList can hold thousands. */
const MAX_REFS = 20
/** A ref's label shows only with at least this much room beside its id. */
const MIN_REF_LABEL = 12
/** A canonical id as a view marks it: `^` and 36 characters. */
const ID_MARK_CHARS = 37
const SUMMARY_KEYS = 3

/** A list value is decoded from a head this long — more than any line can
 *  show — with its real length kept for the "+N more" count. Only for a
 *  codec that declares its array member-wise (`memberCodecOf`), or none: an
 *  atomic array encoding may need its tail, so that one is decoded whole. */
export const MAX_DECODED_ITEMS = 100

export type Decoded =
  | {kind: 'refs', ids: string[], total: number}
  | {kind: 'value', value: unknown, total?: number}

export const decodeProperty = (schema: AnyPropertySchema | undefined, raw: unknown): Decoded => {
  const codec = schema?.codec
  const memberWise = codec === undefined || memberCodecOf(codec) !== undefined
  const total = Array.isArray(raw) && memberWise ? raw.length : undefined
  const head = memberWise && Array.isArray(raw) && raw.length > MAX_DECODED_ITEMS ? raw.slice(0, MAX_DECODED_ITEMS) : raw
  if (!codec) return {kind: 'value', value: head, total}
  if (isRefCodec(codec)) {
    const id = decodeRefId(codec, raw)
    return id ? {kind: 'refs', ids: [id], total: 1} : {kind: 'value', value: raw}
  }
  if (isRefListCodec(codec)) {
    // Within the head, only an entry that decodes is a ref (sync can deliver
    // `[id, 42]`); entries past it are counted unread.
    const ids = decodeRefListIds(codec, head)
    return {kind: 'refs', ids, total: ids.length + (total ?? 0) - (Array.isArray(head) ? head.length : 0)}
  }
  try {
    return {kind: 'value', value: codec.decode(head), total}
  } catch {
    return {kind: 'value', value: head, total}
  }
}

/** Property candidates decoded per block before the rest are only counted. */
const MAX_SCANNED = 200

/** A decoded value that renders as nothing — no refs, no value, an empty
 *  list, or a page's alias list holding just its title (the title is the line). */
export const isBlank = (decoded: Decoded, name: string, block: BlockData): boolean => {
  if (decoded.kind === 'refs') return decoded.total === 0
  const value = decoded.value
  if (value === null || value === undefined || value === '') return true
  if (!Array.isArray(value)) return false
  if (value.length === 0) return true
  return name === aliasesProp.name && value.length === 1 && value[0] === block.content.trim() && (decoded.total ?? 1) === 1
}

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'

const formatDate = (date: Date): string => {
  if (Number.isNaN(date.getTime())) return 'Invalid Date'
  const iso = date.toISOString()
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace(/\.\d{3}Z$/, 'Z')
}

const isListItem = (value: unknown): boolean => isScalar(value) || value instanceof Date

/** What a cut-off list ends with: the count of the items not shown. */
const moreSuffix = (left: number): string => `, …+${left} more`

/** A brief ref list's room: one ref with a minimal `[[label]]` beside its id,
 *  then the count of the rest — the id cannot give way the way a label can. */
const BRIEF_REF_CHARS = '[[]] '.length + MIN_REF_LABEL + ID_MARK_CHARS + moreSuffix(999).length

/** Structured values (an SRS snapshot history, an importer's payload) are
 *  summarized, never dumped — they are what made raw outlines unreadable. A
 *  list is read only until its line is full: a list of records is told by
 *  its first item, a list of scalars is joined until it passes `budget`, and
 *  `total` (the undecoded list's length) counts what was never read. */
const formatValue = (value: unknown, budget: number, from = 0, total?: number): string => {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return formatDate(value)
  if (isScalar(value)) return String(value)
  if (Array.isArray(value)) {
    const count = total ?? value.length
    if (value.length > from && !isListItem(value[from])) return `[${count} items]`
    let joined = ''
    for (let index = from; index < value.length; index++) {
      const item: unknown = value[index]
      if (!isListItem(item)) return `${joined}${moreSuffix(count - index)}`
      const left = count - index - 1
      const separator = index > from ? ', ' : ''
      // Room for the count of what follows, so the line's own clip never cuts it off.
      const space = budget - joined.length - separator.length - (left > 0 ? moreSuffix(left).length : 0)
      const text = formatValue(item, budget)
      // An item that does not fit is counted, never cut — the last one too, so
      // the line's clip cannot take the end of a ref's id. Only a first item
      // is cut, to show something.
      if (text.length > space && (index > from || left > 0)) {
        if (index > from) return `${joined}${moreSuffix(count - index)}`
        return `${text.slice(0, charBoundary(text, Math.max(1, space - 1)))}…${moreSuffix(left)}`
      }
      joined += `${separator}${text}`
    }
    return count > value.length ? `${joined}${moreSuffix(count - value.length)}` : joined
  }
  if (typeof value === 'object') {
    // Enumerate only what is shown (plus one, to know there is more): an
    // importer's object can have hundreds of thousands of keys.
    const keys: string[] = []
    const keyChars = Math.floor(budget / (SUMMARY_KEYS + 1))
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      keys.push(key.length > keyChars ? `${key.slice(0, charBoundary(key, keyChars))}…` : key)
      if (keys.length > SUMMARY_KEYS) break
    }
    return `{${keys.slice(0, SUMMARY_KEYS).join(', ')}${keys.length > SUMMARY_KEYS ? ', …' : ''}}`
  }
  return String(value)
}

/** A plain name (`status`, `interval`, a user's own property) is the graph's
 *  shared vocabulary; a `namespace:`-prefixed one is a plugin's or importer's
 *  (extensions are asked to namespace theirs) — `matrix-event:id`,
 *  `roam:create/time`. The brief form inlines only the first kind and counts
 *  the second, so per-message importer metadata cannot crowd out the text. */
const isNamespaced = (name: string): boolean => name.includes(':')

export interface PropertyRenderer {
  /** The block's properties at the detail the renderer was made for. */
  view(block: BlockData): PropertyView
  /** Type labels for display (`todo`, a user type's name); an unknown
   *  user-type id is dropped rather than printed as a uuid. */
  typeLabels(block: BlockData): string[]
}

/** A JSON path that names one property; the name is checked by
 *  {@link TARGET_PROPERTY_NAME_RE} first. */
const propertyPath = (name: string): string => `$."${name}"`

/** What a ref's target needs, projected at the database: the first alias and
 *  a bounded head of the content, never a whole (possibly huge) row; then which
 *  of `valueTypes` it carries, and each of `names` as its JSON type and value.
 *  A named property is read whole: the caller chose it. Parameters go in text
 *  order: the value types, the paths, then the ref ids. */
const targetRowsSql = (names: readonly string[], valueTypes: boolean): string => `
  SELECT b.id AS id, b.workspace_id AS workspace_id,
         ${firstAliasSql('b.properties_json', 400)} AS alias,
         ${textHeadSql('b.content', 400)} AS content
         ${valueTypes
           ? `, (SELECT json_group_array(t.type) FROM block_types t
                 WHERE t.block_id = b.id AND t.type IN (SELECT value FROM json_each(?))) AS value_types`
           : ''}
         ${names.map((_, index) =>
           `, json_type(b.properties_json, ?) AS type_${index}, json_extract(b.properties_json, ?) AS value_${index}`,
         ).join('')}
    FROM json_each(?) j JOIN blocks b ON b.id = j.value
   WHERE b.deleted = 0
`

/** A `json_extract` cell back to the JSON value it was: SQLite hands an
 *  array or object over as its text, and `true`/`false` as 1/0. */
const jsonCell = (type: unknown, value: unknown): unknown => {
  if (type === 'array' || type === 'object') return typeof value === 'string' ? JSON.parse(value) : value
  if (type === 'true') return true
  if (type === 'false') return false
  return value
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Bind a renderer for a batch of blocks. Per block it picks the properties
 *  it can show — visible ones, plain names first, at most
 *  {@link MAX_PROPERTIES} — and decodes only those through the registry, then
 *  loads their referenced blocks in one query, so a ref renders
 *  as `[[Title]]` or quoted content, then its `^id`, and JSON carries each
 *  target's value and requested properties. A huge bag costs its names, not its decoding (a cost
 *  bound: decoding everything would render the same). Visibility
 *  is the property panel's rule (`isPropertyPanelHiddenProperty`), so an
 *  agent sees what the user sees; a target property the caller names is read
 *  even when hidden, since naming it is the ask. */
export const createPropertyRenderer = async (
  repo: Repo,
  blocks: readonly BlockData[],
  detail: PropertyDetail | 'none',
  {workspaceId, targetProperties = []}: {workspaceId: string} & TargetPropertiesParam,
): Promise<PropertyRenderer> => {
  const unreadable = targetProperties.find(name => !TARGET_PROPERTY_NAME_RE.test(name))
  if (unreadable !== undefined) {
    throw new Error(`targetProperties: ${JSON.stringify(unreadable)} cannot be read; a property name has no " or \\`)
  }
  // Only what the detail can show is prepared: brief inlines the first few
  // plain names, full the first MAX_PROPERTIES, none nothing (type labels
  // still work). The rest are counted.
  const showable = detail === 'brief' ? BRIEF_PROPERTY_COUNT : detail === 'full' ? MAX_PROPERTIES : 0
  const schemas = repo.propertySchemas
  const overrides = repo.propertyEditorOverrides
  const definitions = repo.propertyDefinitions

  interface Prepared {
    shown: Array<{name: string, decoded: Decoded}>
    omitted: number
    hidden: string[]
  }
  const preparedByBlock = new Map<string, Prepared>()
  const refIds = new Set<string>()
  for (const block of showable > 0 ? blocks : []) {
    if (preparedByBlock.has(block.id)) continue
    const bag = block.properties ?? {}
    const plain: string[] = []
    const namespaced: string[] = []
    const hidden: string[] = []
    for (const name of Object.keys(bag)) {
      if (name === typesProp.name) continue
      if (isPropertyPanelHiddenProperty(name, schemas, overrides, definitions)) hidden.push(name)
      else (isNamespaced(name) ? namespaced : plain).push(name)
    }
    // Plain names first, so the cap can never crowd out the shared
    // vocabulary; brief shows plain names only.
    const visible = [...plain, ...namespaced]
    const candidates = detail === 'brief' ? plain : visible
    // Candidates are decoded in order until enough show; one whose DECODED
    // value is blank takes no slot — judged after decoding, since a codec may
    // encode a real value as '' or []. At most MAX_SCANNED are decoded (a cost
    // bound); the rest are counted, not read.
    const shown: Array<{name: string, decoded: Decoded}> = []
    let blank = 0
    let scanned = 0
    for (const name of candidates) {
      if (shown.length >= showable || scanned >= MAX_SCANNED) break
      scanned += 1
      const decoded = decodeProperty(schemas.get(name), bag[name])
      if (isBlank(decoded, name, block)) blank += 1
      else shown.push({name, decoded})
    }
    for (const {decoded} of shown) {
      if (decoded.kind === 'refs') decoded.ids.slice(0, MAX_REFS).forEach(id => refIds.add(id))
    }
    preparedByBlock.set(block.id, {shown, omitted: visible.length - shown.length - blank, hidden})
  }

  // Facet order decides between two value types one target carries.
  const valueProperties = [...(repo.facetRuntime?.read(refTargetValuePropertiesFacet, workspaceId).values() ?? [])]
    .filter(({property}) => TARGET_PROPERTY_NAME_RE.test(property))
  const names = [...new Set([...valueProperties.map(({property}) => property), ...targetProperties])]

  interface Target {
    workspaceId: string
    /** The page's first alias, or null for a block that has none. */
    alias: string | null
    content: string
    /** Which value-contributing types it carries. */
    valueTypes: ReadonlySet<string>
    /** Each of `names` it holds, as stored. */
    values: ReadonlyMap<string, unknown>
  }
  const targets = new Map<string, Target>()
  if (refIds.size > 0) {
    const params: unknown[] = [
      ...(valueProperties.length > 0 ? [JSON.stringify(valueProperties.map(({targetType}) => targetType))] : []),
      ...names.flatMap(name => [propertyPath(name), propertyPath(name)]),
      JSON.stringify([...refIds]),
    ]
    const rows = await repo.db.getAll<Record<string, unknown>>(targetRowsSql(names, valueProperties.length > 0), params)
    for (const row of rows) {
      const alias = typeof row.alias === 'string' ? oneLine(row.alias) : ''
      const values = new Map<string, unknown>()
      names.forEach((name, index) => {
        const type = row[`type_${index}`]
        if (typeof type === 'string' && type !== 'null') values.set(name, jsonCell(type, row[`value_${index}`]))
      })
      const valueTypes = typeof row.value_types === 'string' ? JSON.parse(row.value_types) as string[] : []
      targets.set(row.id as string, {
        workspaceId: row.workspace_id as string,
        alias: alias || null,
        content: oneLine(typeof row.content === 'string' ? row.content : ''),
        valueTypes: new Set(valueTypes),
        values,
      })
    }
  }

  // A ref reads as its page's [[alias]] or its block's quoted content, then
  // its id. The id is what addresses the target —
  // content names nothing, and an alias two pages claim names the older one —
  // so the label gives way to it, never the reverse. References resolve within
  // a workspace, so another workspace's block stays a dangling ((id)) here, as
  // it is everywhere else.
  const refText = (id: string, ownerWorkspaceId: string, budget: number): string => {
    const title = targets.get(id)
    if (title?.workspaceId !== ownerWorkspaceId) return `((${boundDisplayId(id)}))`
    const mark = idMark(id)
    const label = title.alias ?? title.content
    if (!label) return mark
    const [open, close] = title.alias !== null ? ['[[', ']]'] : ['"', '"']
    const room = budget - mark.length - 1 - open.length - close.length
    if (room < MIN_REF_LABEL) return mark
    return `${open}${ellipsize(label, room)}${close} ${mark}`
  }

  /** A target's stored property as a property line would show it, or null when blank. */
  const targetText = (name: string, raw: unknown): string | null => {
    const decoded = decodeProperty(schemas.get(name), raw)
    const text = decoded.kind === 'refs'
      ? formatValue(decoded.ids.slice(0, MAX_REFS).map(idMark), FULL_VALUE_CHARS, 0, decoded.total)
      : formatValue(decoded.value, FULL_VALUE_CHARS, 0, decoded.total)
    return text === '' ? null : clipLine(text, FULL_VALUE_CHARS).text
  }

  const refEntry = (id: string, ownerWorkspaceId: string): RefEntry => {
    const target = targets.get(id)
    if (target?.workspaceId !== ownerWorkspaceId) return {id}
    const entry: RefEntry = {id}
    for (const {targetType, property} of valueProperties) {
      if (!target.valueTypes.has(targetType) || !target.values.has(property)) continue
      const value = targetText(property, target.values.get(property))
      if (value !== null) {
        entry.value = value
        break
      }
    }
    const properties: Record<string, string> = {}
    for (const name of targetProperties) {
      const value = target.values.has(name) ? targetText(name, target.values.get(name)) : null
      if (value !== null) properties[name] = value
    }
    if (Object.keys(properties).length > 0) entry.properties = properties
    return entry
  }

  const display = (decoded: Decoded, block: BlockData, name: string, budget: number): string => {
    if (decoded.kind === 'refs') {
      // Each ref fits the space the list leaves its first item, beside the
      // count of the rest, so no cut can drop a ref's id.
      const space = budget - (decoded.total > 1 ? moreSuffix(decoded.total - 1).length : 0)
      const shown = decoded.ids.slice(0, MAX_REFS).map(id => refText(id, block.workspaceId, space))
      // A ref is shown whole or counted, never cut; when not even the first
      // fits (a long id beside the count), the property says how many it holds.
      if ((shown[0]?.length ?? 0) > space) {
        return decoded.total === 1 ? '[1 ref]' : `[${formatCount(decoded.total)} refs]`
      }
      // Joined like any list, so the count of the rest stays on the line.
      return formatValue(shown, budget, 0, decoded.total)
    }
    // A page's first alias is its title, already on the line; skipped in
    // place, since an alias list can be huge.
    if (name === aliasesProp.name && Array.isArray(decoded.value)) {
      return formatValue(decoded.value, budget, decoded.value[0] === block.content.trim() ? 1 : 0, decoded.total)
    }
    return formatValue(decoded.value, budget, 0, decoded.total)
  }

  return {
    view(block) {
      const prepared = preparedByBlock.get(block.id) ?? {shown: [], omitted: 0, hidden: []}
      const visible: PropertyLine[] = []
      for (const {name, decoded} of prepared.shown) {
        const maxChars = detail === 'full' ? FULL_VALUE_CHARS
          : decoded.kind === 'refs' ? BRIEF_REF_CHARS
            : BRIEF_VALUE_CHARS
        const value = display(decoded, block, name, maxChars)
        if (value === '') continue
        visible.push({
          name: clipLine(name, NAME_CHARS).text,
          value: clipLine(value, maxChars).text,
          ...(decoded.kind === 'refs' ? {refs: decoded.ids.slice(0, MAX_REFS).map(id => refEntry(id, block.workspaceId))} : {}),
        })
      }
      const hidden = prepared.hidden
      return {
        visible,
        omitted: prepared.omitted,
        hidden: boundLabels(hidden, MAX_HIDDEN_NAMES, NAME_CHARS),
      }
    },
    typeLabels(block) {
      // Only a head of the stored list is read (a cost bound); the rest is
      // counted, not resolved.
      const raw = block.properties[typesProp.name]
      if (!Array.isArray(raw)) return []
      const labels = new Set<string>()
      const scanned = Math.min(raw.length, MAX_DECODED_ITEMS)
      for (let index = 0; index < scanned; index++) {
        const typeId: unknown = raw[index]
        if (typeof typeId !== 'string') continue
        const label = repo.types.get(typeId)?.label?.trim()
        if (label) labels.add(label)
        else if (!UUID_RE.test(typeId)) labels.add(typeId)
      }
      return boundLabels([...labels], MAX_TYPES, NAME_CHARS, labels.size + (raw.length - scanned))
    },
  }
}

/** `key:: value` pairs for one line, then the count of what the renderer
 *  left out. */
export const formatPropertyPairs = (lines: readonly PropertyLine[], omitted = 0): string => {
  const pairs = lines.map(line => `${line.name}:: ${line.value}`)
  if (omitted > 0) pairs.push(`+${omitted} props`)
  return pairs.join('  ')
}

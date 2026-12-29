/**
 * Pure helpers for properties-as-blocks field/value children
 * (docs/properties-as-blocks-migration.html §5/§9). A property on a block is a FIELD ROW —
 * a child whose content is the MARKED field form `::((fieldId))` (§7 grammar
 * box: `::` + one whole-block reference span), mirrored into the local
 * `reference_target_id` + `is_field_form` columns — whose own
 * child holds the value (scalar-first: one primary value child). Addressing
 * is BY ID for the canonical form: `reference_target_id` derives textually
 * from the content (no name→schema tier), and the name is
 * recovered by resolving the id → definition wherever it's needed.
 *
 * Recognition (§9) is FLAT — a column read plus context, never a content
 * parse and never an ancestry walk: `is_field_form = 1` (the marker matched)
 * ∧ non-null parent ∧ `reference_target_id` resolves a definition
 * (fieldId-keyed, shadow-tolerant). NOT gated on the workspace flip — the
 * backfill mints field and value rows while the workspace still reads cells,
 * so recognition has to answer the same either side of it. What the flip
 * column governs is the READ/WRITE direction (the processors, dormant
 * pre-flip), not whether a row IS machinery.
 *
 * Recognizing a row is not the same as HIDING it, and this file owns only the
 * first. Property children are ordinary blocks — that is the point of the
 * model, not a leak — so listing them is the default and exclusion is opt-IN
 * (`propertyChildren`), which most queries do not even offer. Which rows a
 * listing leaves out is its view ({@link isLeftOutOfChildrenView}); the
 * outline's comes from its property display mode (`usePropertyDisplayMode`),
 * and the gestures' from the same mode (`visibleChildren.ts`).
 * Content-intrinsic and
 * identical at every depth: a `::` child of ANY block — value rows included —
 * is that block's field row, and an unmarked ref targeting a definition is a
 * plain reference block, full stop (the bit is what makes ref-typed values
 * pointing at definitions unambiguous — no positional rule needed). Callers
 * own the read/write-DIRECTION gate (is the cell or the child the truth);
 * these helpers own the bit/column/definition half, flipped or not.
 *
 * A field row's VALUE SET is exactly its `is_field_form IS NOT 1` children
 * (`isFieldValueChild` / the SQL twin) — a binding selection discipline
 * (§9): every site that enumerates values or selects "the field row for
 * this fieldId" filters by the bit, or a nested `::` row materialized under
 * a field row could be selected as its value and overwritten.
 */

import {
  CodecError,
  memberCodecOf,
  type AnyCodec,
  type AnyPropertySchema,
  type BlockData,
  type ProposedValueChild,
  type PropertyChildrenView,
  type Tx,
} from '@/data/api'
import {
  FIELD_FORM_MARKER,
  isIdCarryingReference,
  isWholeContentReference,
  parseExactReferenceBlockContent,
  referenceBlockContentForId,
} from '@/data/referenceBlock'
import { jsonValuesEqual, persistedJsonKey } from '@/data/internals/jsonCanonical'
import { hasLoneSurrogate } from '@/utils/string'

export const getPropertyFieldTargetId = (
  data: Pick<BlockData, 'referenceTargetId'> | null | undefined,
): string | undefined => data?.referenceTargetId ?? undefined

/** Synchronous fieldId → "is a resolvable definition" predicate, bound to a
 *  workspace registry snapshot by the caller (SameTxCtx /
 *  TxImpl.propertySchemaResolverFor). Shadowed definitions COUNT — losers
 *  stay fieldId-resolvable so their field rows keep classifying (§6). */
export type IsPropertyFieldDefinition = (fieldId: string) => boolean

// §9 selection: the bit + target pair (the JS twin of
// SELECT_PROPERTY_FIELD_CHILD_SQL) — without the bit an unmarked
// `((fieldId))` link row would be selected as the field row.
export const fieldRowsForSchema = (
  children: readonly BlockData[],
  fieldId: string,
): BlockData[] => children.filter(child =>
  child.isFieldForm === true && getPropertyFieldTargetId(child) === fieldId)

/** The flat §9 predicate, bit/column/definition half — the caller supplies
 *  only the flip gate. All three conditions here are content-intrinsic
 *  (recognition is move-proof at any non-root position): the marker bit,
 *  the non-null parent (root half: a workspace-root row has no owner to be
 *  a field OF — its marker is just content; the SQL twins carry the same
 *  `parent_id IS NOT NULL` clause), and the shadow-tolerant definition
 *  resolution of the target. Defined ONCE and composed by every selection
 *  site (§9's named-predicate discipline — hand-rolled restatements are the
 *  recorded failure mode). */
export const isPropertyFieldInstance = (
  data: Pick<BlockData, 'referenceTargetId' | 'parentId' | 'isFieldForm'> | null | undefined,
  isFieldDefinition: IsPropertyFieldDefinition,
): boolean => {
  if (data?.isFieldForm !== true) return false
  if (data.parentId === null) return false
  const fieldId = getPropertyFieldTargetId(data)
  return fieldId !== undefined && isFieldDefinition(fieldId)
}

/** The definition facts a child view needs, bound to one workspace. */
export interface PropertyRowClassifier {
  readonly isFieldDefinition: IsPropertyFieldDefinition
  /** Does the outline's `'non-hidden'` view skip this definition (`outlineSkippedFieldIds`)? */
  readonly isOutlineSkipped: (fieldId: string) => boolean
}

/** Does a child listing under `view` leave `row` out? The JS twin of the SQL
 *  child views (`VISIBLE_CHILDREN_SQL`, `NON_HIDDEN_CHILDREN_SQL`), shared by
 *  `tx.childrenOf` and the copy serializer's prune. A skipped id is a
 *  definition the registry resolved, so that view needs no recognition leg. */
export const isLeftOutOfChildrenView = (
  row: Pick<BlockData, 'referenceTargetId' | 'parentId' | 'isFieldForm'>,
  view: PropertyChildrenView,
  classifier: PropertyRowClassifier,
): boolean => {
  if (view === 'all') return false
  return isPropertyFieldInstance(row,
    view === 'non-hidden' ? classifier.isOutlineSkipped : classifier.isFieldDefinition)
}

/** The value-set half of §9's binding selection discipline: a field row's
 *  values are exactly its children where the bit is NOT set. The bit is
 *  NULL for every underived/unmarked row (never stamped `0`), so the JS
 *  test treats undefined/false as "value candidate" — matching the SQL
 *  twin `is_field_form IS NOT 1`, never `= 0`. */
export const isFieldValueChild = (
  data: Pick<BlockData, 'isFieldForm'>,
): boolean => data.isFieldForm !== true

/** Does `content` carry the field-form marker — the bit DERIVE will stamp?
 *  Inside an open tx the column lags a same-tx create or content edit until
 *  DERIVE runs, which is after MATERIALIZE and after every eager write. */
export const contentIsFieldForm = (content: string): boolean =>
  parseExactReferenceBlockContent(content)?.fieldForm === true

/** A field row's value set — `childrenOf` narrowed by `isFieldValueChild`,
 *  minus any child whose content is already field form: a nested `::` row
 *  created earlier in the same tx has no bit yet, and must not be selected as
 *  a value and overwritten or folded away.
 *
 *  One helper for both writers on purpose: `tx.setProperty`'s eager
 *  dual-write and the deferred materialize processor each select this set
 *  before overwriting or folding what they find in it, so they must not be
 *  able to disagree about what counts. Narrow it here, never at a call
 *  site. */
export const fieldValueChildren = async (
  tx: Pick<Tx, 'childrenOf'>,
  fieldRowId: string,
): Promise<BlockData[]> =>
  (await tx.childrenOf(fieldRowId, undefined))
    .filter(child => isFieldValueChild(child) && !contentIsFieldForm(child.content))


/** Field-row content: the §7 marked field form — the `::` marker + an exact
 *  block-ref to the definition BY ID (`::((fieldId))`). Canonical and
 *  rename-stable — the name lives only on the definition and is resolved via
 *  the id wherever it's actually needed (materialize's cell key, rendering).
 *  `referenceBlockContentForId` guards the span round-trip; the marker
 *  composes safely (a span never starts with whitespace or `:`). */
export const propertyFieldContent = (fieldId: string): string =>
  FIELD_FORM_MARKER + referenceBlockContentForId(fieldId)

const finiteNumberFromContent = (content: string): number => {
  const trimmed = content.trim()
  // Number converts whitespace to zero. Only the optional codec's exact empty spelling denotes unset.
  if (trimmed === '') throw new CodecError('finite number content', content)
  const value = Number(trimmed)
  if (!Number.isFinite(value)) throw new CodecError('finite number content', content)
  return value
}

const booleanFromContent = (content: string): boolean => {
  const normalized = content.trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  throw new CodecError('boolean content', content)
}

const jsonFromContent = (content: string): unknown => {
  try {
    return JSON.parse(content)
  } catch {
    throw new CodecError('JSON content', content)
  }
}

/** Does this codec read `null` as a value? Answered by CALLING it, because no
 *  codec declares it — which means a required codec answers by constructing and
 *  throwing a `CodecError`, stack capture included. Memoized per codec: the
 *  member-grain paths ask once per MEMBER, so a workspace pass over every list
 *  cell would otherwise throw one Error per member of every list in the graph.
 *  Codecs are immutable and long-lived, so the cache is keyed on identity and
 *  never invalidated. */
const nullAcceptance = new WeakMap<AnyCodec, boolean>()
const codecAcceptsNull = (codec: AnyCodec): boolean => {
  const cached = nullAcceptance.get(codec)
  if (cached !== undefined) return cached
  let accepts: boolean
  try {
    codec.decode(null)
    accepts = true
  } catch {
    accepts = false
  }
  nullAcceptance.set(codec, accepts)
  return accepts
}

// Blank is the unset spelling for optional refs and numbers. String codecs
// already use blank for a stored empty string, and JSON spells null explicitly.
const canSpellUnsetAsEmpty = (codec: AnyCodec): boolean =>
  codec.type === 'ref' || codec.type === 'number'

/** The codec ONE value child's content is encoded by: the MEMBER codec for a
 *  multi-valued property, the property's own codec otherwise.
 *
 *  The grain question asked in ONE place. Every path that touches a single
 *  value child — materialize, project, the deferred re-encode, find-replace's
 *  write guard — has to agree about it, and a site reaching for `schema.codec`
 *  directly would read a list codec's whole-array grammar against one member's
 *  text: `["a","b"]` and the string `a` are both "not an array", so the errors
 *  are silent rather than loud. */
export const valueChildCodec = (schema: AnyPropertySchema): AnyCodec =>
  memberCodecOf(schema.codec) ?? schema.codec

/** The characters every reference span OPENS with. Escaping these is what
 *  makes {@link escapeContent}'s output inert to BOTH readers of the grammar:
 *  quoting alone only stops the whole-block parser, and the inline one
 *  (`plugins/references/referenceParser`) scans spans anywhere in content, so
 *  a merely-quoted `"[[Page]]"` is still an inline reference that a rename
 *  rewrites — silently editing the value. Stated as the opener set rather than
 *  by consulting the inline parser because core cannot import a plugin, and
 *  because no span form in either reader can begin any other way. */
const SPAN_OPENERS_RE = /[[(]/g
/** The same class without `g`, for `.test`. A global regex carries `lastIndex`
 *  across calls, so testing with one answers differently on alternate calls. */
const SPAN_OPENER_RE = /[[(]/

/** Does this codec store a value as RAW content, so that the text in the row
 *  is the value itself rather than a formatting of it?
 *
 *  These are the codecs that escape ({@link needsEscape} /
 *  {@link escapeContent}) and whose decode can therefore be looking at an
 *  envelope. One owner because the sites must agree: disagree on the
 *  write/read pair and a value is escaped and never unwrapped; disagree in
 *  {@link contentLosesPropertyValue} and find-replace writes a
 *  value-destroying content instead of refusing it.
 *
 *  `enum` is in the set but reads through its OWN unwrap
 *  ({@link enumValueFromContent}), which claims the whole quoted form rather
 *  than only what `escapeContent` could have produced — it has to keep reading
 *  the JSON spelling its children were written with. Membership in this set is
 *  still what it needs from here: that its text is the value, so it escapes on
 *  the way out and find-replace must refuse content that destroys it.
 *
 *  A discriminator and not a probe, unlike the neighbouring
 *  {@link codecAcceptsNull}: `date` also returns a string unchanged, so
 *  running the codec cannot tell it apart, and it is deliberately NOT in this
 *  set — its text is a canonical instant, not raw content. */
const storesContentVerbatim = (codec: AnyCodec): boolean =>
  codec.type === 'string' || codec.type === 'url' || codec.type === 'enum'

/** Would this text, stored VERBATIM as a value row's content, read back as
 *  something other than itself? A whole-content reference does — one of the
 *  two readers takes it as a pointer rather than text, EMBEDS included
 *  (`isWholeContentReference`, not `isGrammarShapedLabel`: the latter asks
 *  only the whole-block reader, which has no embed form, so `!((id))` was
 *  stored verbatim and a merge then rewrote it). A lone surrogate and a U+0000
 *  do too — the content column returns U+FFFD, for the latter because writes
 *  store no U+0000 (`replaceNul`).
 *
 *  The ENCODER's question, and deliberately wider than
 *  {@link contentLosesPropertyValue}'s — see there for why the two differ. */
const verbatimContentLosesValue = (content: string): boolean =>
  isWholeContentReference(content) || hasLoneSurrogate(content) || content.includes('\u0000')

/** The option value an ENUM value child's content names. The ONE reader, so
 *  that {@link needsEscape}'s enum clause can be stated as its exact negation
 *  and the write/read pair cannot drift.
 *
 *  BOTH spellings, and permanently. The plain one is new (#1080); every value
 *  child written before it holds the JSON one, nothing migrates them, and each
 *  drifts to plain on its next write. So the whole JSON-string-literal form
 *  stays reserved — which is why an option value that is ITSELF quote-shaped
 *  has to be escaped, and not only a reference-shaped one.
 *
 *  Trimmed, like the `date`/`number`/`boolean` readers: this is text a person
 *  types, and a stray space must not read as a different option. An option
 *  whose own value carries edge whitespace is escaped instead, so the round
 *  trip stays total.
 *
 *  One-way across app versions: a client from before #1080 reads only the JSON
 *  spelling. Accepted rather than versioned, because the only spelling such a
 *  client decodes is the one this exists to stop writing (#671). */
const enumValueFromContent = (content: string): string => {
  const trimmed = content.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      // not a JSON string literal — plain text, returned verbatim below
    }
  }
  return trimmed
}

/** Would `s`, written VERBATIM as a value child's content, read back as
 *  something other than `s`? A {@link storesContentVerbatim} codec stores a
 *  value as raw content, so any divergence is silent value loss — the
 *  projection reads the child back and writes THAT over the owner's cell. Only
 *  strings that hit one of these cases are escaped; every other string stays
 *  verbatim in the tree.
 *   - the encoded-null SENTINEL: bare `null` content IS the null value to a
 *     codec that accepts one. Gated on `codecAcceptsNull` — elsewhere there is
 *     no collision, and the string stays verbatim.
 *   - anything {@link verbatimContentLosesValue} names, which is where those
 *     two shapes and why they lose the value are written down.
 *   - for `enum` ONLY, anything {@link enumValueFromContent} would read as a
 *     different string. Its reader claims more than the envelope below — the
 *     whole quoted form, and the trim — so its escape rule is that reader
 *     negated rather than the recursion.
 *
 *  Recursive on the quoted form, or a value that is ITSELF a JSON string
 *  literal of an escapable string would decode one level short. The recursion
 *  is unbounded but the ESCAPE is applied once: `escapeContent`'s output opens
 *  with `"`, carries no span opener and no raw surrogate, so it can never be
 *  MISREAD once stored.
 *
 *  That is not the same as "escaping is idempotent", which it is not: fed back
 *  in as a VALUE, an envelope escapes again (the quoted-form recursion, and
 *  correctly so — a value that happens to look like an envelope is still a
 *  value). Nothing double-escapes today because every re-encode path decodes
 *  first (`core.migratePropertyDefinition`, the materialize processor).
 *  A future one must too; content is not a value. */
const needsEscape = (codec: AnyCodec, s: string): boolean => {
  const trimmed = s.trim()
  if (trimmed === 'null' && codecAcceptsNull(codec)) return true
  if (verbatimContentLosesValue(s)) return true
  // `enum` reserves MORE than `escapeContent`'s signature, so its escape rule
  // is not the recursion below: it is literally "would this read back as
  // itself", asked of the reader that will do the reading.
  if (codec.type === 'enum') return enumValueFromContent(s) !== s
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return needsEscape(codec, parsed)
    } catch {
      // not valid JSON — falls through to "no escaping needed"
    }
  }
  return false
}

/** Does this content name one declared option at FACE VALUE and READ as a
 *  different one? The enum-only destroyer, and the whole of it.
 *
 *  Both halves are needed. Without the first, every legacy JSON-spelled row is
 *  refused a safe edit — replacing `open` with `done` inside the stored
 *  `"open"` yields `"done"`, which reads as `done` and is exactly right, and
 *  no other reading of that text is an option at all. Without the second there
 *  is no ambiguity to resolve, so nothing to refuse.
 *
 *  Asked of the CODEC both times, which is the only thing that knows the
 *  option set — `encode` is where `codecs.enum` keeps its membership check. */
const enumReadingIsAmbiguous = (codec: AnyCodec, content: string): boolean => {
  const read = enumValueFromContent(content)
  if (read === content) return false
  const names = (value: string): boolean => {
    try {
      codec.encode(codec.decode(value))
      return true
    } catch {
      return false
    }
  }
  return names(content) && names(read)
}

export const verbatimValueTextProblem = (content: string): 'lone-surrogate' | 'field-form' | undefined => {
  if (hasLoneSurrogate(content)) return 'lone-surrogate'
  if (parseExactReferenceBlockContent(content)?.fieldForm) return 'field-form'
  return undefined
}

/** Would writing this text into a value row DESTROY the property's value?
 *  For write paths that set `content` directly rather than encoding a typed
 *  value — find-replace is the one caller. They bypass
 *  `encodedValueToContent`, so they cannot escape, and must refuse instead.
 *
 *  NARROWER than {@link verbatimContentLosesValue} on purpose: only a MARKED
 *  span destroys anything — it stamps `is_field_form`, `isFieldValueChild`
 *  drops the row from the value set, and the owner's key goes with it,
 *  silently (#688). An UNMARKED span stays in the value set and decodes
 *  right back, so `Roadmap` → `[[Roadmap]]` must keep working.
 *
 *  The null SENTINEL is the third destroyer: bare `null` content IS the
 *  unset value to a codec that accepts one.
 *
 *  Scoped to the codecs that store content verbatim: everything else either
 *  emits machine-formatted text that cannot take these shapes, or (`ref`) is
 *  span-shaped by design and already refused by its own decode. */
export const contentLosesPropertyValue = (
  schema: AnyPropertySchema,
  content: string,
): boolean => {
  // At GRAIN (`valueChildCodec`): the row being rewritten is ONE value child,
  // so a `string-list` member is governed by the string rules its own content
  // was written under, not by the list codec's.
  const codec = valueChildCodec(schema)
  if (!storesContentVerbatim(codec)) return false
  if (content.trim() === 'null' && codecAcceptsNull(codec)) return true
  // `enum` is the one codec in this set whose text is not simply its own
  // value, so it has one destroyer the others do not: its reader unwraps the
  // quoted form, and content carrying none of the shapes below can therefore
  // land the owner on a DIFFERENT declared option than the text names. Not a
  // key vanishing — a wrong value, which no later read can tell from a right
  // one. Narrower than "whatever the encoder would have escaped": that also
  // refuses a SAFE edit inside a legacy-spelled row, which has only one
  // reading and is the common case until those rows drift.
  //
  // Content naming no option at all needs nothing here — the caller's own
  // decode throws on it (`valueChildContentToEncoded`).
  if (codec.type === 'enum' && enumReadingIsAmbiguous(codec, content)) return true
  return verbatimValueTextProblem(content) !== undefined
}

const unicodeEscape = (c: string): string =>
  `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`

/** Store `s` as content that reads back as exactly `s` and as nothing else.
 *  `JSON.stringify` carries the value (and spells lone surrogates as ASCII
 *  escapes); the extra opener escaping neutralizes the reference grammar.
 *  `JSON.parse` undoes both, so the decode needs no counterpart — only
 *  {@link isEscapedEnvelope} to know it is looking at one. */
const escapeContent = (s: string): string =>
  JSON.stringify(s).replace(SPAN_OPENERS_RE, unicodeEscape)

/** A whole JSON string literal, or an array bracket that directly opens another. */
const JSON_STRING_OR_NESTED_BRACKET_RE = /"(?:[^"\\]|\\.)*"|\[(?=\[)/g
/** A span opener directly followed by the same opener. */
const DOUBLED_OPENER_RE = /([[(])(?=\1)/g

/** Respell JSON text so that neither reference reader finds a span in it,
 *  while `JSON.parse` reads back the same value — for every JSON-spelled
 *  value child, where any span is an accident of serialization that a rename
 *  or merge would rewrite.
 *
 *  Every span form in either reader needs a doubled opener (`[[` or `((`;
 *  `!((` and `[label](((` included), so breaking each pair is enough: inside a
 *  string literal the first of the pair is `\u`-escaped, and outside one —
 *  where JSON has no `(` and `[` only opens an array — a space separates the
 *  brackets. A lone opener stays as written, so the text stays readable and
 *  searchable. Narrower than {@link escapeContent}, which must escape every
 *  opener so an envelope identifies itself. */
const grammarInertJson = (serialized: string): string =>
  serialized.replace(JSON_STRING_OR_NESTED_BRACKET_RE, match =>
    match === '[' ? '[ ' : match.replace(DOUBLED_OPENER_RE, unicodeEscape))

/** Could `trimmed` have come out of {@link escapeContent}? A JSON string
 *  literal carrying no literal span opener — the two properties escapeContent
 *  guarantees, and the second is what makes the shape self-identifying rather
 *  than merely quote-shaped. Necessary, not sufficient: the caller still
 *  confirms it parses and that the payload was worth escaping. */
const isEscapedEnvelope = (trimmed: string): boolean =>
  trimmed.startsWith('"') && trimmed.endsWith('"') && !SPAN_OPENER_RE.test(trimmed)

const encodedValueToContent = (codec: AnyCodec, encoded: unknown): string => {
  if (encoded === undefined) return ''
  if (encoded === null) return !canSpellUnsetAsEmpty(codec) && codecAcceptsNull(codec) ? 'null' : ''
  if (codec.type === 'ref') {
    // A ref value child holds the reference in editable `((id))` form — the
    // same block-reference affordance as everywhere else, and the same shape
    // as the field row's own `((fieldId))` — so `core.deriveReferenceTarget`
    // stamps it and reference maintenance (merge retarget, inline-deleted)
    // sees it. The CELL keeps a bare id (`codecs.ref` encodes via `string`);
    // only the child content is reference-shaped.
    if (typeof encoded !== 'string') return JSON.stringify(encoded)
    // An EMPTY ref is not a reference — it is the absence of one. `codecs.ref`
    // encodes a cleared/default ref as EXACTLY `''`, and rendering that as
    // `(())` would be unparseable content that `referenceBlockContentForId`
    // refuses, aborting the whole tx over a normal "clear this property" write.
    // Empty content is right here: the row survives, its derived column stays
    // NULL, and the projection reads the key as unset. Match `''` EXACTLY, not
    // `.trim() === ''`: a whitespace-only id is a MALFORMED reference (not a
    // clear), so it must reach `referenceBlockContentForId` — which throws on a
    // whitespace/parens id — rather than silently unsetting the property here,
    // the same silent property-loss that guard exists to prevent.
    if (encoded === '') return ''
    return referenceBlockContentForId(encoded)
  }
  if (storesContentVerbatim(codec)) {
    if (typeof encoded !== 'string') return JSON.stringify(encoded)
    return needsEscape(codec, encoded) ? escapeContent(encoded) : encoded
  }
  if (codec.type === 'date') {
    if (typeof encoded !== 'string') return JSON.stringify(encoded)
    return encoded
  }
  if (codec.type === 'number' || codec.type === 'boolean') {
    return String(encoded)
  }
  const serialized = JSON.stringify(encoded)
  return serialized === undefined ? '' : grammarInertJson(serialized)
}

/** Named references require the target derived for this exact stored content.
 * Proposed content must supply a freshly resolved target, never an old row's. */
export type ValueChildContent = string | ProposedValueChild

const textOfValueChild = (value: ValueChildContent): string =>
  typeof value === 'string' ? value : value.content

/** How a `ref` value row's text reads. The decoder and
 *  {@link awaitsReferenceTarget} both ask here, so they cannot disagree about
 *  which rows are waiting on a stamp. */
type RefValueReading =
  | {readonly kind: 'id'; readonly id: string}
  | {readonly kind: 'awaits-target'}
  | {readonly kind: 'not-a-reference'}

export const readRefValue = (content: string, referenceTargetId: string | null | undefined): RefValueReading => {
  const exact = parseExactReferenceBlockContent(content)
  if (!exact || exact.fieldForm) return {kind: 'not-a-reference'}
  // ID forms remain readable before derivation (including sync arrival).
  if (isIdCarryingReference(exact)) return {kind: 'id', id: exact.id}
  return referenceTargetId == null ? {kind: 'awaits-target'} : {kind: 'id', id: referenceTargetId}
}

const contentToEncodedValue = (
  codec: AnyCodec,
  content: string,
  referenceTargetId?: string | null,
): unknown => {
  // Unwrap ONLY what `escapeContent` could have produced. Quote-wrapping alone
  // is not that signature: a person can type `"[[Page]]"` into a value row, and
  // find-replace can turn the inside of an ordinary quoted value into a span —
  // both then decoded to the unquoted string, silently dropping the quotes the
  // user wrote. The discriminator is free, because escaping openers is already
  // what makes the envelope inert: a real envelope carries NO literal `[` or
  // `(`, so content that has one was written by someone else and is text.
  if (storesContentVerbatim(codec) && isEscapedEnvelope(content.trim())) {
    try {
      const parsed: unknown = JSON.parse(content.trim())
      if (typeof parsed === 'string' && needsEscape(codec, parsed)) return parsed
    } catch {
      // not valid JSON — falls through to the sentinel/default handling below
    }
  }
  // Continue to read the original null spelling in stored rows.
  if (((content === '' && canSpellUnsetAsEmpty(codec)) || content.trim() === 'null') && codecAcceptsNull(codec)) {
    return codec.encode(codec.decode(null))
  }
  switch (codec.type) {
    case 'ref': {
      const read = readRefValue(content, referenceTargetId)
      if (read.kind === 'not-a-reference') throw new CodecError('whole-value reference', content)
      if (read.kind === 'awaits-target') throw new CodecError('resolved named reference', content)
      return read.id
    }
    case 'string':
    case 'url':
      return content
    case 'enum':
      // BARE content the encoder would have ESCAPED was not written by the
      // encoder. `verbatimContentLosesValue` is the encoder's own reason for
      // escaping ({@link needsEscape}), so an option value in one of those
      // shapes is only ever stored enveloped — and reading the bare form back
      // as that option accepts a row the grammar will edit out from under it.
      // A reference-shaped option typed straight into a value child is the
      // case: it decodes as the option, and then a rename rewrites the live
      // span, after which the same row is off-menu and the key is gone.
      //
      // Refusing the shape rather than each spelling of it, so a shape added
      // to `verbatimContentLosesValue` later is covered here without an edit.
      // The envelope forms are unaffected: an escaped value carries no span
      // opener by construction, and the legacy JSON spelling of one is
      // quote-wrapped, so neither is whole-content reference-shaped.
      if (verbatimContentLosesValue(content)) {
        throw new CodecError('an escaped enum value', content)
      }
      // No membership check here, and deliberately: `valueChildContentToEncoded`
      // runs the codec's `encode`, which IS `requireMember`, over whatever this
      // returns — and it is the only route by which a value child reaches a
      // cell. A second copy here refused nothing the first did not (#1088).
      //
      // The unwrap above already answers the ESCAPED subset of what this
      // reads, and answers it identically — an escaped envelope is a JSON
      // string literal, so `enumValueFromContent` parses the same payload out
      // of it. This case is what additionally reads the bare JSON spelling
      // every value child was written with before #1080.
      return enumValueFromContent(content)
    case 'date':
      return content.trim() === '' ? null : content.trim()
    case 'number':
      return finiteNumberFromContent(content)
    case 'boolean':
      return booleanFromContent(content)
    default:
      return jsonFromContent(content)
  }
}

/** A value row that names its target (`[[name]]`) and has no target derived on
 *  this device yet. Its member is UNKNOWN here, not absent: the decoder refuses
 *  it only because the stamp that would answer it has not run, and another
 *  device may have projected it into the cell. A `::[[name]]` FIELD row awaiting
 *  its target is not a field row yet, so its values are outside this. */
export const awaitsReferenceTarget = (
  schema: AnyPropertySchema,
  row: ValueChildContent,
): boolean => valueChildCodec(schema).type === 'ref'
  && readRefValue(textOfValueChild(row), typeof row === 'string' ? undefined : row.referenceTargetId).kind === 'awaits-target'

/** Encode ONE value child's content, at {@link valueChildCodec} grain — a
 *  whole scalar value, or one member of a multi-valued property. */
export const encodedToValueChildContent = (
  schema: AnyPropertySchema,
  encoded: unknown,
): string => encodedValueToContent(valueChildCodec(schema), encoded)

/** Does a failed `encode` mean this value cannot be STORED, or only that it
 *  cannot be canonicalized?
 *
 *  `enum` alone: its option set is a promise to every consumer that switches
 *  on it, and nothing else on this path asks the write side (#1088). Every
 *  other codec keeps its stored encoding — it decoded, so it is readable, and
 *  a codec a runtime extension registers may use the same lenient-read design
 *  for the same reason `enum` does, where re-canonicalizing through a stricter
 *  write side would drop a value the codec means to preserve.
 *
 *  THROUGH THE WHOLE MEMBER CHAIN, because a `list(enum)` holds options just
 *  as a scalar `enum` does and nothing about the nesting changes that. Walking
 *  it is shorter than justifying a depth: stop at one level and the levels
 *  below are a limit to explain, while the two directions stay in agreement
 *  for a separate reason — that `propertyCellValueRejection` asks this at
 *  every storage grain it would materialize.
 *
 *  No cycle guard. A codec whose member chain loops describes an infinitely
 *  nested value, so its own `encode` and `decode` recur forever too; it is
 *  broken before this asks it anything. */
const enforcesWriteSide = (codec: AnyCodec): boolean => {
  if (codec.type === 'enum') return true
  const member = memberCodecOf(codec)
  return member !== undefined && enforcesWriteSide(member)
}

/** The form `encoded` is STORED as under `codec`, or a throw saying it cannot
 *  be stored at all. `encode(decode(v))`, so tolerant text ("1" for a number,
 *  a date string) lands in the canonical shape `tx.setProperty` would write.
 *
 *  A codec may READ more than it WRITES: `codecs.enum`'s `decode` requires
 *  only a string, so a value whose option was removed stays editable, while
 *  its `encode` rejects that value. Whether the write side is ENFORCED is
 *  decided HERE for every caller and not at each of them — the cell → children
 *  direction and the children → cell direction disagreeing about it is exactly
 *  how a raw write is accepted and then silently dropped by the projection
 *  that follows it.
 *
 *  {@link enforcesWriteSide} says which codecs those are. */
const storedFormOf = (codec: AnyCodec, encoded: unknown): unknown => {
  const decoded = codec.decode(encoded)
  try {
    return codec.encode(decoded)
  } catch (cause) {
    if (enforcesWriteSide(codec)) throw cause
    return encoded
  }
}

/** Why the materialize direction cannot carry `encoded` as a value of
 *  `schema`, or null when it can.
 *
 *  ONE owner for the question `MATERIALIZE_PROPERTY_CHILDREN_PROCESSOR`
 *  rejects a write over, so a producer that wants to refuse a value BEFORE
 *  the write asks exactly what the processor will ask rather than a
 *  hand-rolled decode that drifts from it. Content promotion is one such
 *  producer.
 *
 *  TWO legs, because the processor takes two steps on a cell value that can
 *  fail. The first is {@link storedFormOf} and not a bare `decode`, so this
 *  asks of a cell exactly what the projection will ask of the children
 *  materialized from it — the two drifting is how an off-menu `enum` value
 *  raw-written here was accepted and then dropped by that projection, the
 *  writing tx long since committed. The second is not redundant:
 *  `codecs.ref().decode` accepts any
 *  string, while `referenceBlockContentForId` refuses one that cannot be read
 *  back as `((id))` — so a ref-typed key meeting `Some Person` passes the
 *  decode and throws at the render. It asks for EVERY value child the value
 *  implies, so a refList naming one unrenderable member is refused rather than
 *  silently losing that member at materialize time.
 *
 *  Note what that does NOT cover: `Mary` is refused by neither leg, so a
 *  ref-typed key can still take a one-word value and store it as a block id
 *  nothing resolves. This asks exactly what the processor asks, and the
 *  processor accepts that — a stricter rule belongs in a producer's own
 *  acceptance check, never here, or the two would disagree about what a write
 *  may contain. */
export interface PropertyCellValueRejection {
  readonly reason: 'decode' | 'content'
  readonly cause: unknown
}

export const propertyCellValueRejection = (
  schema: AnyPropertySchema,
  encoded: unknown,
): PropertyCellValueRejection | null => {
  try {
    // {@link storedFormOf}, not a bare `decode`: the projection that reads
    // these children back runs the write side for `enum`, so asking less here
    // accepts a raw `tx.update({properties})` of an off-menu value, writes its
    // child, and then has the projection drop the key — the original tx long
    // since committed. The two directions ask one question.
    storedFormOf(schema.codec, encoded)
  } catch (cause) {
    return {reason: 'decode', cause}
  }
  try {
    encodedPropertyValueToChildContents(schema, encoded)
  } catch (cause) {
    return {reason: 'content', cause}
  }
  return null
}

/** Decode one scalar value or list member. ID references parse textually;
 * named references use the row's derived target from ordinary alias resolution. */
export const valueChildContentToEncoded = (
  schema: AnyPropertySchema,
  value: ValueChildContent,
): unknown => {
  const codec = valueChildCodec(schema)
  // {@link storedFormOf} owns the canonicalization AND, for `enum`, the
  // membership check that keeps an off-menu value child out of the owner's
  // cell (#1088). Refusing is §9's graceful path: the key reads unset and the
  // row keeps its text.
  //
  // What that costs is NOT "a removed option unsets every block using it" — a
  // config edit fans out in the editing tx and the fan-out REFUSES rather than
  // writing, so the removal is rejected and the values stay. It costs where no
  // row edit fires to be refused: an option set that moves in CODE. #1097.
  return storedFormOf(codec, contentToEncodedValue(codec, textOfValueChild(value),
    typeof value === 'string' ? undefined : value.referenceTargetId))
}

/** What a value child's stored text is worth under a DIFFERENT codec:
 *  the text to store, or nothing this codec can read.
 *
 *  Deliberately NOT a verdict on whether anything was LOST. One unreadable row
 *  is not a loss — the projection may never have read it, or a sibling may
 *  carry the same member — and only the aggregate can say. That question has
 *  one owner, {@link projectedValueCount}, at the grain it is asked about.
 *  A converted row can carry its encoding for a transaction to choose the target's named link. */
export type ValueChildConversion =
  | {readonly outcome: 'converted'; readonly content: string; readonly encoded?: unknown}
  | {readonly outcome: 'unreadable'}

/** How `to` would spell `held` so that it reads the same value back, at
 *  {@link valueChildCodec} grain — or null when it has no such spelling.
 *  Asked by RUNNING it, because only the codec can say: a `to` that re-spells
 *  the value into text it reads back as something else has moved the value
 *  rather than carrying it.
 *
 *  Null is the answer wherever the two types disagree about the VALUE — the
 *  number codec reads back 42 where the string `42` went in, so a coercion
 *  has no spelling that holds and an identity codec has one for anything.
 *
 *  `''` is a legal spelling, which is why callers test `=== null`. */
const spellingThatHolds = (
  to: AnyPropertySchema,
  held: unknown,
): string | null => {
  try {
    const respelled = encodedToValueChildContent(to, held)
    return jsonValuesEqual(valueChildContentToEncoded(to, respelled), held)
      ? respelled
      : null
  } catch {
    // `to` cannot write this value, or cannot read back what it wrote.
    return null
  }
}

/** Does `content`, left exactly as stored, already read back as `held` under
 *  `to`? Asked by RUNNING it, like {@link spellingThatHolds}, because only the
 *  codec can say. */
const holdsUnder = (
  to: AnyPropertySchema,
  content: ValueChildContent,
  held: unknown,
): boolean => {
  try {
    return jsonValuesEqual(valueChildContentToEncoded(to, content), held)
  } catch {
    return false
  }
}

/** The value `from` holds, re-spelled by `to`. Only the codec that WROTE the
 *  text can say what it holds.
 *
 *  Every decline here is a case the text route then answers. */
const valueRoute = (
  from: AnyPropertySchema,
  to: AnyPropertySchema,
  content: ValueChildContent,
): ValueChildConversion => {
  let held: unknown
  try {
    held = valueChildContentToEncoded(from, content)
  } catch {
    // This ROW is stale under the codec that was publishing it — nothing here
    // knows what it holds, whatever is true of the rest of the property.
    return {outcome: 'unreadable'}
  }
  // ALREADY RIGHT: the stored text reads back as this value under `to` as it
  // stands, so re-spelling it would rewrite the row to say the same thing.
  // Checked before canonicalizing because this pass writes every consuming
  // row in the user's own tx: an `enum` whose children still hold the JSON
  // spelling would otherwise have every one of them rewritten by an option
  // being ADDED, an edit that changes no value and that a person reads as
  // harmless. Those rows drift to the plain spelling when their value is next
  // written, which is the only time the text needs to move.
  if (holdsUnder(to, content, held)) return {outcome: 'converted', content: textOfValueChild(content)}
  const respelled = spellingThatHolds(to, held)
  if (respelled === null) return {outcome: 'unreadable'}
  // A reference must come from the authored span, not an ID manufactured by
  // encoding arbitrary text (including a name's bracket syntax) as an ID.
  if (isWholeContentReference(respelled)) return textRoute(to, content)
  return {outcome: 'converted', content: respelled, encoded: held}
}

/** `content` re-read under `to`, as if it had just been typed into the row. */
const textRoute = (
  to: AnyPropertySchema,
  content: ValueChildContent,
): ValueChildConversion => {
  let encoded: unknown
  try {
    encoded = valueChildContentToEncoded(to, content)
  } catch {
    return {outcome: 'unreadable'}
  }
  try {
    return {outcome: 'converted', content: encodedToValueChildContent(to, encoded), encoded}
  } catch {
    // DEFENCE IN DEPTH, and unreachable through any caller today: `to` just
    // produced `encoded` from this text, and the only writer that throws
    // (`referenceBlockContentForId`) is fed an id the same parser canonicalized.
    // Keeping the stored text rather than throwing, because a throw here aborts
    // the caller's whole transaction over a row that already projects correctly.
    return {outcome: 'converted', content: textOfValueChild(content)}
  }
}

/**
 * Re-read ONE value child's text for a property whose codec changed, at
 * {@link valueChildCodec} grain. The owner of which reading wins.
 *
 * THE VALUE FIRST, because what the property HELD is what a re-type has to
 * carry and the text alone cannot say what that is: the JSON `"x"` and the
 * three-character string `"x"` are the same text
 * under two codecs (#1055). Taking the text's own reading keeps the spelling
 * and swaps the value, and swaps the CELL with it.
 *
 * The {@link textRoute} answers wherever the {@link valueRoute} declines.
 */
export const convertValueChildContent = (
  from: AnyPropertySchema,
  to: AnyPropertySchema,
  content: ValueChildContent,
): ValueChildConversion => {
  const carried = valueRoute(from, to, content)
  if (carried.outcome === 'converted') return carried
  return textRoute(to, content)
}

/** How many VALUES a projected cell holds — the grain every "did this change
 *  take something away" question is asked at.
 *
 *  A multi-valued property's count is its member count; a scalar holds one
 *  value or none. `null` is NOT a value where the codec accepts one: that is
 *  the encoded form of CLEARED (`optionalRef`/`optionalNumber` encode `unset`
 *  as `null`), so narrowing such a property to its required twin drops a
 *  sentinel rather than losing anything a person typed. */
export const projectedValueCount = (
  schema: AnyPropertySchema,
  encoded: unknown,
): number => {
  if (encoded === undefined) return 0
  if (encoded === null && codecAcceptsNull(valueChildCodec(schema))) return 0
  return memberCodecOf(schema.codec) === undefined
    ? 1
    : (encoded as readonly unknown[]).length
}

/**
 * The content of EVERY value child backing one encoded property value, in
 * sibling order — one for a single-valued property, one PER MEMBER for a
 * multi-valued one (§5/§9: a refList is N sibling `((id))` values, not a JSON
 * array in one child). Sibling order IS list order; the reconciler that writes
 * these keeps the two the same and the projection reads them back in it.
 *
 * MULTIPLICITY IS PRESERVED: `[2, 2, 3]` is three value children, and a member
 * repeated in the value is a repeated sibling. The value children are NOT
 * deduped, though the scalar rule one grain up does fold equal-content
 * siblings — there they are redundant copies of ONE value, so folding loses
 * nothing, while here they are two members and folding would silently rewrite
 * the user's list.
 *
 * Its cost is that two devices concurrently writing `[a, b]` and `[a, c]`
 * converge to `[a, b, a, c]`. That is a conflict left VISIBLE for the user to
 * resolve by deleting a row, which is what the scalar rule does with a
 * divergent peer instead of silently choosing. Properties that are genuinely
 * sets (`types`, `alias`) get that from their WRITERS, not from storage.
 */
export const encodedPropertyValueToChildContents = (
  schema: AnyPropertySchema,
  encoded: unknown,
): string[] => {
  const member = memberCodecOf(schema.codec)
  if (member === undefined) return [encodedValueToContent(schema.codec, encoded)]
  // Callers reach here only past their own decode gate, which a list codec
  // fails on anything but an array — so this is a broken-codec assertion, not
  // a user-reachable path.
  if (!Array.isArray(encoded)) throw new CodecError('array', encoded)
  // `undefined` is ABSENCE to a scalar codec, which renders it as empty
  // content. An array ELEMENT cannot be absent: `JSON.stringify` writes it as
  // `null`, so that is what the cell already stores for it, and rendering it as
  // empty content instead would make the same `setProperty` call succeed before
  // the flip and fail after it. Normalize to the persisted form first.
  //
  // `Array.from`, never `map`: a SPARSE array is the second spelling of that
  // same absence, and `map` skips a hole without calling its callback — so the
  // normalization right above would be bypassed for exactly the element that
  // needs it, and `[, 'x']` would store what `[null, 'x']` does not.
  const members = Array.from(encoded, item => (item === undefined ? null : item))
  const contents = members.map(item => encodedValueToContent(member, item))
  // EVERY member must read back as itself. A scalar can afford a content that
  // does not round-trip — empty content is how `codecs.ref` spells a CLEARED
  // ref, and a scalar may be cleared — but a list member may not: the
  // projection reads the content, so a member that comes back as anything else
  // is silently a different list, one member shorter or one member changed,
  // with no error anywhere.
  //
  // Stated as the round trip rather than as its symptoms, because the symptoms
  // arrive one per codec: a `null` member of a `string` list renders EMPTY and
  // reads back as `''`, which the earlier "is the content empty and
  // unparseable?" test let through — the cell kept `[null]` while the child
  // said `''`, and the next projection published the `''` over it.
  //
  // HERE and not in `codecs.refList().encode`: a refList's member IS the scalar
  // ref codec, so refusing a value in the list that the member codec accepts
  // would break the `Codec.member` contract. Pre-flip, where no value child is
  // written at all, the cell → children pass reports such a key instead.
  for (const [i, content] of contents.entries()) {
    let readBack: unknown
    try {
      // {@link storedFormOf} as well as the read, because that is the whole
      // call the projection makes on this content (`valueChildContentToEncoded`
      // at member grain). Asking less here is how a `list(enum)` cell took an
      // off-menu member, had its child written, and then had the projection
      // drop it — and one level further down, how `list(list(enum))` derived
      // `[]` from a cell that was accepted. The grains agree because each one
      // is ASKED, not because a predicate models the nesting.
      readBack = storedFormOf(member, contentToEncodedValue(member, content))
    } catch {
      throw new CodecError('a list member that reads back from its content', members[i])
    }
    if (!jsonValuesEqual(readBack, members[i])) {
      throw new CodecError('a list member that reads back from its content', members[i])
    }
  }
  return contents
}

/**
 * Aggregate a field row's value children back into the property's encoded
 * value — `undefined` when nothing parses, which the projection reads as
 * §9's "key unset, rows stay visible and fixable".
 *
 * A scalar reads its first decodable or pending reference row in sibling order.
 * Multi-valued: every parseable member, in sibling order, multiplicity and all
 * ({@link encodedPropertyValueToChildContents} says why the members are not a
 * set). An unparseable MEMBER
 * drops only itself — the same rule `decodeRefListIds` already applies to a
 * malformed element of a stored list (#189), for the same reason: one bad
 * member must not strip the whole field.
 *
 * CALLED ONLY WHEN A LIVE FIELD ROW WAS OBSERVED, which is what lets a
 * multi-valued property with no parseable member answer `[]` rather than
 * `undefined`: the field row's existence IS the difference between an
 * explicitly empty list and an unset key, and removing the field row is how a
 * property is unset. Every caller gates on that first — the projection on
 * `fieldRows.length`, the rename and the deferred re-encode on `sawFieldRow` —
 * so the rule lives here rather than at each of them, and they cannot drift
 * into disagreeing about what an empty field row means.
 *
 * NO whole-list canonicalization: members are canonicalized one at a time, and
 * the `member` contract (`encode` is element-wise) makes the array of
 * canonical members the canonical array. Doing it again through the list codec
 * would also make one member's shape error throw away every other member.
 */
export const childContentsToEncodedPropertyValue = (
  schema: AnyPropertySchema,
  contents: Iterable<ValueChildContent>,
  storedWhileAwaiting: unknown,
): unknown | undefined => {
  if (memberCodecOf(schema.codec) === undefined) {
    return firstScalarValue(schema, contents, {storedWhileAwaiting})?.value
  }
  const members: unknown[] = []
  for (const content of contents) {
    try {
      members.push(valueChildContentToEncoded(schema, content))
    } catch {
      // Drop only this member — see the note above.
    }
  }
  return members
}

/** An unresolved name reserves its position: reading or writing a later peer would change the
 *  winner when the name resolves. Other unreadable text stays available for editing in the outline. */
const firstScalarValue = <T extends ValueChildContent>(
  schema: AnyPropertySchema, contents: Iterable<T>, {writing, storedWhileAwaiting}: {
    writing?: string; storedWhileAwaiting: unknown
  },
): {row: T; value: unknown} | undefined => {
  let blank: T | undefined
  for (const row of contents) {
    try {
      const value = valueChildContentToEncoded(schema, row)
      // Enter at the start of a value inserts a blank sibling before it.
      if (value === null && textOfValueChild(row) === '') {
        blank ??= row
        continue
      }
      return {row, value}
    } catch {
      if (awaitsReferenceTarget(schema, row) || textOfValueChild(row) === writing) {
        return {row, value: storedWhileAwaiting}
      }
    }
  }
  return blank === undefined ? undefined : {row: blank, value: null}
}

/** Writers and editors can repair a sole unreadable row in place. Multiple unreadable peers
 *  have no identifiable winner. Matching the write's own text keeps a repeated reconcile on
 *  the same row even when that text cannot decode (a cleared required ref). */
export const scalarValueRow = <T extends ProposedValueChild>(
  schema: AnyPropertySchema, values: readonly T[], writing?: string,
): T | undefined =>
  firstScalarValue(schema, values, {writing, storedWhileAwaiting: undefined})?.row ?? (values.length === 1 ? values[0] : undefined)

export const scalarDuplicates = (
  values: readonly BlockData[], primary: BlockData | undefined, content: string,
): BlockData[] => values.filter(row => row !== primary && row.content === content)

/** What a value row is, for comparison. `denotesValue` is false when the row's
 *  text does not decode: such a row denotes NOTHING, which is why its `key` is
 *  its own identity and equal to nothing — not even to another row carrying the
 *  same broken text. Two rows both edited to `not a reference` are two
 *  independently fixable blocks; unlike two equal VALID members, neither is in
 *  the projected cell, so nothing can recreate one that was folded or reaped. */
export interface MemberKey {
  readonly key: string
  readonly denotesValue: boolean
}

export interface MemberKeys {
  row: (row: Pick<BlockData, 'id' | 'content'> & {readonly referenceTargetId?: string | null}) => MemberKey
  /** A DESIRED member's key, from the content the cell implies. Always a value
   *  key in practice — it came from the encoder — and the fallback is shaped so
   *  it can never equal a row key. */
  content: (content: string) => string
}

/** How one property's value children are compared to EACH OTHER: by decoded
 *  value for a multi-valued property, by raw text otherwise. ONE factory,
 *  because every place that folds equal value rows asks — the cross-field-row
 *  union below, the member reconciler, and the duplicate-field-row collapse —
 *  and a disagreement between any two of them is silent in both directions. */
export const memberKeysFor = (schema: AnyPropertySchema | null): MemberKeys => {
  if (schema === null || memberCodecOf(schema.codec) === undefined) {
    // Single-valued: text IS the comparison, unchanged, and equal-content
    // duplicates are copies of one value rather than occurrences.
    return {
      row: row => ({key: `c${row.content}`, denotesValue: true}),
      content: content => `c${content}`,
    }
  }
  return decodedMemberKeysFor(schema)
}

/** A cell folds only rows that denote the same value. Unreadable copies keep independent identities. */
export const decodedMemberKeysFor = (schema: AnyPropertySchema): MemberKeys => {
  const valueKey = (content: ValueChildContent): string | undefined => {
    try {
      return `v${persistedJsonKey(valueChildContentToEncoded(schema, content))}`
    } catch {
      return undefined
    }
  }
  return {
    row: row => {
      const key = valueKey(row)
      return key === undefined
        ? {key: `r${row.id}`, denotesValue: false}
        : {key, denotesValue: true}
    },
    content: content => valueKey(content) ?? `c${content}`,
  }
}

/**
 * Fold one definition's value rows ACROSS its field rows, into the order the
 * owner's cell reads them in.
 *
 * THE cross-field-row rule. Duplicate field rows are a transient conflict that
 * `collapseDuplicateFieldRow` resolves by folding a duplicate's member into an
 * equal one under the survivor and moving a divergent one over as a peer — so
 * this is the UNION the collapse will produce, never a concatenation.
 * Concatenating predicts a list the collapse never builds: two field rows
 * carrying the same members (two offline devices materializing one value)
 * double it, and the doubled cell is then what the reconciler is asked to
 * reproduce, minting a member to match. Every caller that aggregates a cell
 * from children comes through here for that reason — the projection, the
 * rename re-key and the deferred re-encode — because a site that skips it
 * turns a transient duplicate into permanent multiplicity.
 *
 * WITHIN one field row multiplicity is KEPT, because there two equal rows are
 * two members ({@link encodedPropertyValueToChildContents} says why).
 *
 * Each entry carries the content the caller will PUBLISH, which is not always
 * the row's stored text — the re-encode pass canonicalizes a member first, and
 * passes the canonical form so what it unions is what it publishes.
 */
export const unionValuesAcrossFieldRows = <T extends Pick<BlockData, 'id' | 'content'>>(
  schema: AnyPropertySchema | null,
  perFieldRow: readonly (readonly T[])[],
): T[] => unionFieldValues(perFieldRow, memberKeysFor(schema))

export const unionFieldValues = <T extends Pick<BlockData, 'id' | 'content'>>(
  perFieldRow: readonly (readonly T[])[],
  keys: MemberKeys,
  onDuplicate?: (copy: T, survivor: T) => void,
): T[] => {
  const unioned: T[] = []
  const seen = new Map<string, T>()
  for (const values of perFieldRow) {
    // Each row is judged against the rows BEFORE it and never against itself,
    // which is what keeps within-row multiplicity a property of every row
    // rather than only the first: a later row's `[b, b]` is two members, and
    // marking `b` seen as we went folded the second into the first.
    const rowKeys = new Map<string, T>()
    for (const value of values) {
      const {key} = keys.row(value)
      const survivor = seen.get(key)
      if (survivor) onDuplicate?.(value, survivor)
      else {
        unioned.push(value)
        if (!rowKeys.has(key)) rowKeys.set(key, value)
      }
    }
    for (const [key, row] of rowKeys) seen.set(key, row)
  }
  return unioned
}

/** This definition's value rows under `siblings`, GROUPED BY FIELD ROW and each
 *  group in `(order_key, id)` order — or `null` when the owner carries no field
 *  row for it, which is the precondition
 *  {@link childContentsToEncodedPropertyValue} is called under.
 *
 *  Grouped, not flat, because the caller's next step is
 *  {@link unionValuesAcrossFieldRows} and a flat list has already lost the
 *  boundary that rule turns on. */
export const fieldRowValues = async (
  tx: Pick<Tx, 'childrenOf'>,
  siblings: readonly BlockData[],
  fieldId: string,
  isFieldDefinition: IsPropertyFieldDefinition,
): Promise<BlockData[][] | null> => {
  const groups: BlockData[][] = []
  for (const sibling of siblings) {
    // Field-row content is `::((fieldId))` — id-addressed and rename-stable
    // (§7). The fieldId equality picks THIS definition's rows; the shared §9
    // recognizer supplies the bit + root + resolvability conditions.
    if (getPropertyFieldTargetId(sibling) !== fieldId) continue
    if (!isPropertyFieldInstance(sibling, isFieldDefinition)) continue
    groups.push(await fieldValueChildren(tx, sibling.id))
  }
  return groups.length === 0 ? null : groups
}

export const rowsProjectToValue = (
  schema: AnyPropertySchema, rows: readonly ValueChildContent[], encoded: unknown,
): boolean => jsonValuesEqual(childContentsToEncodedPropertyValue(schema, rows, undefined), encoded)

/**
 * Does `encoded` come back UNCHANGED through the value-child machinery?
 *
 * The machinery's own question, asked by running it rather than by reasoning
 * about what a value looks like: encode it into the children it implies, then
 * project those back. `propertyDefinitionSynthesis` needs it to prove a preset
 * can carry a key's stored values before applying a definition retroactively.
 *
 * At WHOLE-PROPERTY grain, so a multi-valued schema is asked about all of its
 * members at once.
 */
export const valueSurvivesChildRoundTrip = (
  schema: AnyPropertySchema,
  encoded: unknown,
): boolean => {
  try {
    const contents = encodedPropertyValueToChildContents(schema, encoded)
    return !contents.some(hasLoneSurrogate) && rowsProjectToValue(schema, contents, encoded)
  } catch {
    return false
  }
}

export const propertiesEqual = (
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean => jsonValuesEqual(a, b)

/** Shared by `isPropertyValueRow` / `resolvePropertyValueFieldSchema`: the
 *  field row `source` is a value child of, or null when `source` isn't a
 *  property value child at all — its parent, when that parent is a
 *  recognized field row AND `source` itself is not a `::` row (a marked
 *  child of a field row is that field row's own nested field row, never its
 *  value — §9's binding selection discipline). */
const propertyValueFieldRow = async (
  tx: Tx,
  source: Pick<BlockData, 'parentId' | 'workspaceId' | 'isFieldForm'>,
): Promise<BlockData | null> => {
  if (source.parentId === null) return null
  if (!isFieldValueChild(source)) return null
  const parent = await tx.get(source.parentId)
  if (parent === null) return null
  return (await isPropertyFieldRow(tx, parent)) ? parent : null
}

/**
 * Is `row` ITSELF a recognized property field row — the `::((fieldId))`
 * child that carries a property's identity on its owner (docs/properties-as-blocks-migration.html §9)?
 * The flat predicate directly: bit ∧ non-null parent ∧ shadow-tolerant
 * definition resolution (`tx.isPropertyFieldDefinition`). Not flip-gated —
 * see the module header: the backfill mints these rows before the flip, and
 * these consumers REWRITE CONTENT, so a gate here is a window in which
 * deleting a definition or a linked page mangles real property machinery.
 *
 * Write paths need this for the same reason they need the value-row check, one
 * level up: a field row's content IS the property's identity, so rewriting it
 * doesn't corrupt a value, it detaches the property from its owner entirely
 * (see `inlineDeletedBlockReferences` — deleting a DEFINITION block would
 * otherwise inline every field row keyed to it).
 */
export const isPropertyFieldRow = async (
  tx: Tx,
  row: Pick<BlockData, 'id' | 'parentId' | 'workspaceId' | 'referenceTargetId' | 'isFieldForm'>,
): Promise<boolean> => {
  return isPropertyFieldInstance(row, (fieldId) =>
    tx.isPropertyFieldDefinition(row.workspaceId, fieldId))
}

/**
 * Is `source` a property VALUE row — the direct non-`::` child of a
 * recognized field row (docs/properties-as-blocks-migration.html §9)? Shared write-side primitive: a value
 * child's content IS
 * the property's value (ref-typed as `((targetId))`, scalar-typed as its
 * codec's canonical text), so any write path that rewrites `content` without
 * knowing this can corrupt a typed value or silently detach it from its
 * owner's projected cell (see `inlineDeletedBlockReferences` — #404 item 4 —
 * and the find-replace codec guard — #404 item 5 — for two call sites that
 * need exactly this question answered before they write).
 */
export const isPropertyValueRow = async (
  tx: Tx,
  source: Pick<BlockData, 'parentId' | 'workspaceId' | 'isFieldForm'>,
): Promise<boolean> => (await propertyValueFieldRow(tx, source)) !== null

/** If `source` is a property VALUE row, resolve the schema its field row is
 *  keyed to — null when `source` isn't a value row, OR when the field's
 *  fieldId doesn't resolve to an active schema (shadowed/orphaned/foreign-
 *  workspace definitions never project into a cell, per
 *  `tx.resolvePropertyFieldSchema`, so there is no live codec to validate
 *  against). Lets a write path check, BEFORE writing, whether a proposed new
 *  `content` would still decode under the owning property's codec (#404
 *  item 5 — `applyContentReplaceMutator` is the first caller). */
export const resolvePropertyValueFieldSchema = async (
  tx: Tx,
  source: Pick<BlockData, 'parentId' | 'workspaceId' | 'isFieldForm'>,
): Promise<AnyPropertySchema | null> => {
  const fieldRow = await propertyValueFieldRow(tx, source)
  const fieldId = fieldRow?.referenceTargetId ?? null
  if (fieldId === null) return null
  return tx.resolvePropertyFieldSchema(source.workspaceId, fieldId)
}

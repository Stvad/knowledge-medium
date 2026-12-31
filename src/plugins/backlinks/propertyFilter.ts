/** Resolves how a registered property is filtered in the backlinks UI.
 *
 *  Pulls together three sources of truth and presents a single shape
 *  the filter form consumes:
 *    - the codec's `where` capability (is this storage-comparable?),
 *    - the codec's `type` discriminator (date/number get richer
 *      comparison operators; everything else with `where` is eq-only),
 *    - the `refTargetValuePropertiesFacet` (a ref/refList to a known
 *      target type is presented as a filter on the target's default
 *      inner property — daily-notes contributes daily-note:date).
 *  A predicate reaches down from an ancestor unless the property's owner
 *  contributed it to `selfScopedPropertiesFacet`.
 *
 *  Keeps domain-specific knowledge (daily-note-as-date) in the
 *  contributing plugin. The UI never special-cases a property name. */
import {
  isRefCodec,
  isRefListCodec,
  type AnyPropertySchema,
  type BlockPredicate,
} from '@/data/api'
import type { QueryableField, RefTargetValueProperty } from '@/data/facets.js'
import { resolveRefTargetComparableProperty } from '@/data/refTargetComparableProperty'

export type PropertyFilterOperatorId =
  | 'eq' | 'lt' | 'lte' | 'gt' | 'gte' | 'between'
  | 'exists-true' | 'exists-false'

export type PropertyFilterInputKind = 'date' | 'number' | 'boolean' | 'text'

export interface PropertyFilterAffordance {
  /** Operator menu surfaced in the filter form for this property. */
  readonly operators: readonly PropertyFilterOperatorId[]
  /** Input control to render for value rows. `exists-*` operators
   *  render zero inputs regardless. */
  readonly inputKind: PropertyFilterInputKind
  /** Parse a raw `<input>` string into the operand the predicate
   *  builder expects. Returning `undefined` means "no value yet" — the
   *  builder treats that as incomplete input. */
  parse(raw: string): unknown
  /** Build a complete `BlockPredicate` for the given operator + values.
   *  Returns `null` when the input is incomplete (e.g. missing operand
   *  on a comparison). */
  build(operator: PropertyFilterOperatorId, values: readonly string[]): BlockPredicate | null
}

const INCOMPLETE = Symbol('incomplete')

/** Everything about an affordance but the scope its predicates get, which
 *  `resolvePropertyFilter` decides from the property. */
interface ValueAffordance extends Omit<PropertyFilterAffordance, 'build'> {
  whereValue(operator: PropertyFilterOperatorId, values: readonly string[]): unknown | typeof INCOMPLETE
}

const COMPARISON_OPERATORS: readonly PropertyFilterOperatorId[] = [
  'eq', 'lt', 'lte', 'gt', 'gte', 'between', 'exists-true', 'exists-false',
]

const EQ_OPERATORS: readonly PropertyFilterOperatorId[] = ['eq', 'exists-true', 'exists-false']

const PRESENCE_OPERATORS: readonly PropertyFilterOperatorId[] = ['exists-true', 'exists-false']

const operatorArity = (op: PropertyFilterOperatorId): 0 | 1 | 2 =>
  op === 'exists-true' || op === 'exists-false' ? 0 : op === 'between' ? 2 : 1

/** Affordance for a scalar codec, keyed by the codec's `type`
 *  discriminator. Date and number get the full comparison menu; other
 *  where-capable codecs (string/url/boolean) keep eq-only. */
const scalarAffordance = (codecType: string, whereCapable: boolean): ValueAffordance => {
  const operators = !whereCapable
    ? PRESENCE_OPERATORS
    : codecType === 'date' || codecType === 'number'
      ? COMPARISON_OPERATORS
      : EQ_OPERATORS
  const inputKind: PropertyFilterInputKind =
    codecType === 'date' ? 'date'
      : codecType === 'number' ? 'number'
        : codecType === 'boolean' ? 'boolean'
          : 'text'

  const parse = (raw: string): unknown => {
    if (raw === '') return undefined
    if (codecType === 'date') {
      // <input type="date"> yields `YYYY-MM-DD`; pin to UTC midnight
      // so encoded values line up with stored ISO strings byte-for-byte.
      const d = new Date(`${raw}T00:00:00.000Z`)
      return Number.isNaN(d.getTime()) ? undefined : d
    }
    if (codecType === 'number') {
      const n = Number(raw)
      return Number.isFinite(n) ? n : undefined
    }
    if (codecType === 'boolean') return raw === 'true'
    return raw
  }

  return {
    operators,
    inputKind,
    parse,
    whereValue: (operator, values) => buildScalarWhereValue(operator, values, parse),
  }
}

const buildScalarWhereValue = (
  operator: PropertyFilterOperatorId,
  values: readonly string[],
  parse: (raw: string) => unknown,
): unknown | typeof INCOMPLETE => {
  if (operator === 'exists-true') return {exists: true}
  if (operator === 'exists-false') return null
  if (operator === 'between') {
    const lo = parse(values[0] ?? '')
    const hi = parse(values[1] ?? '')
    if (lo === undefined || hi === undefined) return INCOMPLETE
    return {between: [lo, hi]}
  }
  const operand = parse(values[0] ?? '')
  if (operand === undefined) {
    // Empty input on `=` keeps the legacy "empty = match unset"
    // sugar so existing user mental model isn't disrupted.
    return operator === 'eq' ? null : INCOMPLETE
  }
  return {[operator]: operand}
}

/** Wrap a scalar affordance with the typed-query `target` traversal so
 *  a ref/refList property surfaces the inner property's UX. */
const targetTraversalAffordance = (
  inner: ValueAffordance,
  innerPropertyName: string,
): ValueAffordance => ({
  ...inner,
  whereValue: (operator, values) => {
    // ref points to a live target row, regardless of inner props.
    if (operator === 'exists-true') return {target: {}}
    if (operator === 'exists-false') return null
    const innerValue = inner.whereValue(operator, values)
    return innerValue === INCOMPLETE ? INCOMPLETE : {target: {[innerPropertyName]: innerValue}}
  },
})

const presenceOnlyAffordance: ValueAffordance = {
  operators: PRESENCE_OPERATORS,
  inputKind: 'text',
  parse: () => undefined,
  whereValue: operator =>
    operator === 'exists-true' ? {exists: true}
      : operator === 'exists-false' ? null
        : INCOMPLETE,
}

const resolveValueAffordance = (
  schema: AnyPropertySchema,
  schemas: ReadonlyMap<string, AnyPropertySchema>,
  targets: ReadonlyMap<string, RefTargetValueProperty>,
  fields: ReadonlyMap<string, QueryableField>,
): ValueAffordance => {
  if (isRefCodec(schema.codec) || isRefListCodec(schema.codec)) {
    const inner = resolveRefTargetComparableProperty(schema, schemas, {fields, targets, allowLists: true})
    return inner
      ? targetTraversalAffordance(scalarAffordance(inner.codec.type, true), inner.name)
      : presenceOnlyAffordance
  }
  return scalarAffordance(schema.codec.type, schema.codec.where !== undefined)
}

export const resolvePropertyFilter = (
  schema: AnyPropertySchema,
  schemas: ReadonlyMap<string, AnyPropertySchema>,
  {targets, fields, selfScoped}: {
    targets: ReadonlyMap<string, RefTargetValueProperty>
    fields: ReadonlyMap<string, QueryableField>
    selfScoped: ReadonlySet<string>
  },
): PropertyFilterAffordance => {
  const {whereValue, ...affordance} = resolveValueAffordance(schema, schemas, targets, fields)
  const scope = selfScoped.has(schema.name) ? 'self' : 'ancestor'
  return {
    ...affordance,
    build: (operator, values) => {
      const value = whereValue(operator, values)
      return value === INCOMPLETE ? null : {scope, where: {[schema.name]: value}}
    },
  }
}

export const propertyFilterOperatorArity = operatorArity

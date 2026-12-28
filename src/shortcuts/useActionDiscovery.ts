import { useMemo } from 'react'
import { actionTransformsFacet, actionsFacet } from '@/extensions/core.js'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import type { FacetRuntime } from '@/facets/facet.js'
import { useFacetValue } from '@/hooks/useFacetValue.js'
import { useActiveContextsState, type ActiveContextsMap } from './ActiveContexts.js'
import { actionRuntimeKey, resolveEffectiveActions } from './effectiveActions.js'
import { keybindingOverridesFacet } from './keybindingOverrides.js'
import { contextConfigsByTypeFrom } from './runAction.js'
import type {
  ActionConfig,
  ActionContextConfig,
  ActionContextType,
  ActiveContextInfo,
  ShortcutBinding,
} from './types.js'

/**
 * The shared "what actions exist, and in which active contexts" discovery both
 * the command palette and the shortcut-help overlay build on. It resolves the
 * effective action list ONCE (transforms + keybinding overrides applied), the
 * active-context configs, and each action's effective binding — the surface
 * both features re-derive on top of, rather than each re-walking the facets.
 *
 * The list is UNFILTERED on purpose: the palette hides its own opener and
 * `isVisible === false` actions, while the help overlay wants every bound
 * action (including the palette opener) shown. Layer those product-specific
 * filters in the consumer, not here.
 */
export interface ActionDiscovery {
  readonly runtime: FacetRuntime
  /** Raw active-context state (context type → the handler's dependencies). */
  readonly active: ActiveContextsMap
  /** Every registered context config, keyed by type. */
  readonly contextConfigsByType: Map<ActionContextType, ActionContextConfig>
  /** All effective actions (transforms + overrides applied), UNFILTERED.
   *  Live: see {@link useEffectiveActions}. */
  readonly actions: readonly ActionConfig[]
  /** Active contexts as `{config, dependencies}`, config-resolved and
   *  filtered to registered types. */
  readonly activeContexts: ActiveContextInfo[]
  /** The effective binding(s) for an action — its post-override
   *  `defaultBinding`, or an empty list when it has none. */
  readonly bindingsFor: (action: Pick<ActionConfig, 'context' | 'id'>) => readonly ShortcutBinding[]
}

const NO_BINDINGS: readonly ShortcutBinding[] = []

/**
 * The effective action list, kept current with every facet it is made from.
 *
 * A contribution can change in place: `setRuntimeContributions` leaves
 * `runtime` identity untouched, and a bucket an app effect owns is replayed
 * onto each fresh runtime only after that runtime has first rendered. So the
 * list is derived from the facet VALUES, each followed with
 * `useFacetValue`, which re-reads when it subscribes; a memo keyed on
 * `runtime` with its own change listener would miss a push that lands
 * between its render and its subscription.
 *
 * Narrower than {@link useActionDiscovery}: no active-contexts
 * subscription, so consumers don't re-render on every focus move.
 */
export function useEffectiveActions(): readonly ActionConfig[] {
  const actions = useFacetValue(actionsFacet)
  const transforms = useFacetValue(actionTransformsFacet)
  const overrides = useFacetValue(keybindingOverridesFacet)
  return useMemo(
    () => resolveEffectiveActions(actions, transforms, overrides),
    [actions, transforms, overrides],
  )
}

export function useActionDiscovery(): ActionDiscovery {
  const runtime = useAppRuntime()
  const active = useActiveContextsState()
  const allActions = useEffectiveActions()

  const contextConfigsByType = useMemo(
    () => contextConfigsByTypeFrom(runtime),
    [runtime],
  )

  const {actions, bindingsFor} = useMemo(() => {
    const bindingsByActionId = new Map<string, ShortcutBinding[]>()
    for (const action of allActions) {
      if (!action.defaultBinding) continue
      bindingsByActionId.set(actionRuntimeKey(action), [{
        ...action.defaultBinding,
        action: action.id,
      }])
    }
    const getBindings = (action: Pick<ActionConfig, 'context' | 'id'>): readonly ShortcutBinding[] =>
      bindingsByActionId.get(actionRuntimeKey(action)) ?? NO_BINDINGS
    return {actions: allActions, bindingsFor: getBindings}
  }, [allActions])

  const activeContexts = useMemo<ActiveContextInfo[]>(
    () => Array.from(active.entries()).flatMap(([type, dependencies]) => {
      const config = contextConfigsByType.get(type)
      return config ? [{config, dependencies}] : []
    }),
    [active, contextConfigsByType],
  )

  return {runtime, active, contextConfigsByType, actions, activeContexts, bindingsFor}
}

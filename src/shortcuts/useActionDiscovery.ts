import { useEffect, useMemo, useState } from 'react'
import { useAppRuntime } from '@/extensions/runtimeContext.js'
import type { FacetRuntime } from '@/facets/facet.js'
import { useActiveContextsState, type ActiveContextsMap } from './ActiveContexts.js'
import { actionsFacet } from '@/extensions/core.js'
import { actionRuntimeKey, getEffectiveActions } from './effectiveActions.js'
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
 *
 * Reactive to in-place contributions: keybinding overrides and some actions
 * are pushed via `setRuntimeContributions` (no runtime identity change), so a
 * `useMemo` keyed on `runtime` alone would keep serving the list as it stood
 * at first render. Subscribing to those facets' change listeners (the same
 * mechanism `HotkeyReconciler` uses) bumps a generation that re-resolves the
 * actions.
 */
export interface ActionDiscovery {
  readonly runtime: FacetRuntime
  /** Raw active-context state (context type → the handler's dependencies). */
  readonly active: ActiveContextsMap
  /** Every registered context config, keyed by type. */
  readonly contextConfigsByType: Map<ActionContextType, ActionContextConfig>
  /** All effective actions (transforms + overrides applied), UNFILTERED. */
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
 * The effective action list, re-resolved when one of its inputs changes in
 * place.
 *
 * `setRuntimeContributions` leaves `runtime` identity untouched, so a
 * `useMemo` keyed on `runtime` alone serves the list as it stood at first
 * render. Two inputs arrive that way and are watched:
 *  - keybinding overrides (a mid-session remap changes the chords);
 *  - actions themselves (theme-toggle's per-theme commands, birthday), which
 *    their owner pushes from an app effect, after this hook first rendered.
 *
 * `actionTransformsFacet`, the third input `getEffectiveActions` reads, is
 * not watched: transforms only arrive through extension resolution, which
 * builds a fresh runtime.
 *
 * Narrower than {@link useActionDiscovery}: no active-contexts
 * subscription, so consumers don't re-render on every focus move.
 */
export function useEffectiveActions(): readonly ActionConfig[] {
  const runtime = useAppRuntime()
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const bump = () => setGeneration(g => g + 1)
    const stopOverrides = runtime.onFacetChange(keybindingOverridesFacet.id, bump)
    const stopActions = runtime.onFacetChange(actionsFacet.id, bump)
    return () => {
      stopOverrides()
      stopActions()
    }
  }, [runtime])
  return useMemo(
    () => getEffectiveActions(runtime),
    // `generation` re-resolves after an in-place override or action change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runtime, generation],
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

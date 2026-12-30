// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ran: [] as string[]}))

// A focused block: its Normal Mode context was activated after Global, so its
// group is listed first. The labels are real: core's for the block commands,
// extension commands for the ones searched by name.
vi.mock('../useCommandPaletteActions.ts', () => {
  const normal = (id: string, description: string) => ({id, description, context: 'normal-mode'})
  const global = (id: string, description: string) => ({id, description, context: 'global'})
  return {
    useCommandPaletteActions: () => ({
      actions: [
        normal('create_block_below_and_edit', 'Create block below (or as child) and enter edit mode'),
        normal('collapse_into_parent', 'Collapse current block into its parent and focus parent'),
        normal('move_right', 'Move focus right (beside it in the panel, else the panel on the right)'),
        normal('timer.toggle', 'Start / stop timer on this block'),
        normal('property-rows.block.non-hidden', 'Properties in outline, this block: Show non-hidden properties'),
        normal('open_focused_in_panel', 'Open focused block in the sidebar stack'),
        normal('undo', 'Undo'),
        normal('go_to_parent', 'Go to parent'),
        normal('toggle_collapse', 'Toggle block collapse'),
        global('undo', 'Undo'),
        global('open_extensions_settings', 'Manage extensions'),
        global('open_preferences', 'Open preferences'),
        global('home-page.open', 'Open Home'),
        global('season.orient', 'Orient — close the current season and open the next'),
        global('system-theme-auto.toggle-dark', 'Toggle dark / light mode'),
      ],
      activeContexts: [
        {config: {type: 'global', displayName: 'Global'}, dependencies: {}},
        {config: {type: 'normal-mode', displayName: 'Normal Mode'}, dependencies: {}},
      ],
      bindingsFor: () => [],
    }),
  }
})
vi.mock('@/shortcuts/useActionContext.js', () => ({useActionContext: () => {}}))
vi.mock('@/shortcuts/runAction.js', () => ({
  useRunAction: () => (actionId: string) => { state.ran.push(actionId) },
}))
vi.mock('@/shortcuts/ActiveContexts.js', () => ({
  useActiveContextsState: () => new Map(),
  editorViewFromActiveContexts: () => undefined,
}))

import { CommandPalette } from '../CommandPalette.tsx'
import { commandPaletteToggle } from '../toggleStore.ts'

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
Element.prototype.scrollIntoView ??= () => {}

const shown = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[cmdk-item]'), el => el.getAttribute('data-value'))
const selected = () =>
  document.querySelector('[cmdk-item][aria-selected="true"]')?.getAttribute('data-value')
const headings = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[cmdk-group]:not([hidden]) [cmdk-group-heading]'), el => el.textContent)

const openAndType = async (query: string) => {
  commandPaletteToggle.open()
  render(<CommandPalette/>)
  await waitFor(() => expect(shown()).toHaveLength(15))
  const input = document.querySelector('[cmdk-input]')!
  fireEvent.change(input, {target: {value: query}})
  return input
}

afterEach(() => {
  cleanup()
  commandPaletteToggle.close()
  state.ran.length = 0
})

describe('CommandPalette ranking', () => {
  it.each([
    ['Open Home', 'home-page.open'],
    ['Orient', 'season.orient'],
    ['Toggle dark', 'system-theme-auto.toggle-dark'],
  ])('typing the label %j and pressing Enter runs that command, not a loose match on the focused block', async (query, actionId) => {
    const input = await openAndType(query)

    await waitFor(() => expect(selected()).toBe(`global:${actionId}`))
    expect(shown()[0]).toBe(`global:${actionId}`)

    fireEvent.keyDown(input, {key: 'Enter'})
    expect(state.ran).toEqual([actionId])
  })

  it('keeps the focused block first when both groups match equally well', async () => {
    await openAndType('undo')

    await waitFor(() => expect(selected()).toBe('normal-mode:undo'))
    expect(headings()).toEqual(['Normal Mode', 'Global'])
  })

  it('does not let a skipped separator decide between two word-start matches', async () => {
    // "H" starts a word in "non-hidden" and in "Open Home"; the two scores
    // differ in the fourth decimal, in Global's favour.
    await openAndType('H')

    await waitFor(() => expect(selected()).toBe('normal-mode:property-rows.block.non-hidden'))
    expect(headings()).toEqual(['Normal Mode', 'Global'])
  })

  it('ranks by the label a row shows, not by its id', async () => {
    // "Manage extensions" has an id that starts with "open" and a label
    // without it, so it follows a label with "open" anywhere in it.
    await openAndType('open')

    await waitFor(() => expect(selected()).toBe('normal-mode:open_focused_in_panel'))
    expect(shown().indexOf('global:season.orient')).toBeLessThan(shown().indexOf('global:open_extensions_settings'))
  })

  it('orders rows no label matches by the match on the rest of their text', async () => {
    await openAndType('normal undo')

    await waitFor(() => expect(selected()).toBe('normal-mode:undo'))
  })

  it('puts a group named by the query above one that matches it loosely', async () => {
    // No label matches "Global". Every Global row is found by its heading;
    // two Normal Mode rows are found by scattered letters.
    await openAndType('Global')

    await waitFor(() => expect(headings()).toEqual(['Global', 'Normal Mode']))
    expect(shown()).toContain('normal-mode:toggle_collapse')
  })

  it('re-ranks rows that match again after a typo is deleted', async () => {
    // "undp" drops both Undo rows and keeps loose matches; deleting the "p"
    // brings them back, and they must come back on top.
    const input = await openAndType('undp')
    await waitFor(() => expect(shown()).not.toContain('normal-mode:undo'))
    expect(shown()).toContain('normal-mode:collapse_into_parent')

    fireEvent.change(input, {target: {value: 'und'}})

    await waitFor(() => expect(selected()).toBe('normal-mode:undo'))
    expect(shown()[0]).toBe('normal-mode:undo')
    fireEvent.keyDown(input, {key: 'Enter'})
    expect(state.ran).toEqual(['undo'])
  })

  it('moves the groups again when a new query favours the other one', async () => {
    const input = await openAndType('Orient')
    await waitFor(() => expect(headings()).toEqual(['Global', 'Normal Mode']))

    fireEvent.change(input, {target: {value: 'collapse'}})

    await waitFor(() => expect(selected()).toBe('normal-mode:collapse_into_parent'))
    expect(headings()[0]).toBe('Normal Mode')
  })

  it('drops a group with no matching row', async () => {
    await openAndType('preferences')

    await waitFor(() => expect(shown()).toEqual(['global:open_preferences']))
    expect(headings()).toEqual(['Global'])
  })

  it('does not rank a group by text all its rows share', async () => {
    // "g" starts the Global context's id, so it finds every Global row, and
    // it starts one Normal Mode label.
    const input = await openAndType('g')

    await waitFor(() => expect(selected()).toBe('normal-mode:go_to_parent'))
    expect(headings()).toEqual(['Normal Mode', 'Global'])
    // Undo is found by the context alone, so it follows a Global row whose
    // label has a "g", though it is registered first.
    expect(shown().indexOf('global:system-theme-auto.toggle-dark')).toBeLessThan(shown().indexOf('global:undo'))
    fireEvent.keyDown(input, {key: 'Enter'})
    expect(state.ran).toEqual(['go_to_parent'])
  })

  it('finds a row by an id its label does not spell out', async () => {
    await openAndType('theme-auto')

    await waitFor(() => expect(shown()).toEqual(['global:system-theme-auto.toggle-dark']))
  })

  it('shows the empty state when nothing matches', async () => {
    await openAndType('zzzz')

    await waitFor(() => expect(shown()).toEqual([]))
    expect(document.querySelector('[cmdk-empty]')?.textContent).toBe('No results found.')
  })

  it.each(['', ' '])('lists groups in context order for the query %j', async query => {
    await openAndType(query)

    expect(headings()).toEqual(['Normal Mode', 'Global'])
    expect(shown()[0]).toBe('normal-mode:create_block_below_and_edit')
  })
})

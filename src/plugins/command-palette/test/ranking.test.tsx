// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ran: [] as string[]}))

// A focused block: its Normal Mode context was activated after Global, so its
// group is listed first.
vi.mock('../useCommandPaletteActions.ts', () => {
  const normal = (id: string, description: string) => ({id, description, context: 'normal-mode'})
  const global = (id: string, description: string) => ({id, description, context: 'global'})
  return {
    useCommandPaletteActions: () => ({
      actions: [
        normal('create_block_below_and_edit', 'Create block below (or as child) and enter edit mode'),
        normal('collapse_into_parent', 'Collapse current block into its parent and focus parent'),
        normal('open_focused_in_panel', 'Open focused block in the sidebar stack'),
        normal('undo', 'Undo'),
        normal('toggle_collapse', 'Toggle block collapse'),
        global('undo', 'Undo'),
        global('open_extensions_settings', 'Manage extensions'),
        global('open_preferences', 'Open preferences'),
        global('quick_find', 'Find or create page or block'),
        global('rebuild_query_stats', 'Rebuild query statistics (ANALYZE)'),
        global('export_sqlite_db', 'Download raw SQLite database (.db)'),
        global('theme-toggle.toggle', 'Cycle through themes'),
        global('create_node_in_active_panel', 'New node'),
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
import { rankGroups } from '../ranking.ts'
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
  await waitFor(() => expect(shown()).toHaveLength(13))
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
    ['Download', 'export_sqlite_db'],
    ['Manage', 'open_extensions_settings'],
  ])('typing %j and pressing Enter runs that command, not a loose match on the focused block', async (query, actionId) => {
    const input = await openAndType(query)

    await waitFor(() => expect(selected()).toBe(`global:${actionId}`))
    expect(shown()[0]).toBe(`global:${actionId}`)
    expect(headings()).toEqual(['Global', 'Normal Mode'])

    fireEvent.keyDown(input, {key: 'Enter'})
    expect(state.ran).toEqual([actionId])
  })

  it.each([
    // The same label in both groups.
    ['undo', 'normal-mode:undo', 'global:undo'],
    // "S" starts a word in "sidebar" and in "SQLite"; the two scores differ
    // in the fourth decimal, by letter case, in Global's favour.
    ['S', 'normal-mode:open_focused_in_panel', 'global:export_sqlite_db'],
  ])('keeps the focused block first when both groups match %j equally well', async (query, first, rival) => {
    await openAndType(query)

    await waitFor(() => expect(selected()).toBe(first))
    expect(headings()).toEqual(['Normal Mode', 'Global'])
    expect(shown()).toContain(rival)
  })

  it('ranks by the label a row shows, not by its id', async () => {
    // "Manage extensions" has an id that starts with "open" and is
    // registered ahead of "Open preferences".
    await openAndType('open')

    await waitFor(() => expect(selected()).toBe('normal-mode:open_focused_in_panel'))
    expect(shown().indexOf('global:open_preferences')).toBeLessThan(shown().indexOf('global:open_extensions_settings'))
  })

  it('does not rank a group by text all its rows share', async () => {
    // "n" starts the Normal Mode context's id, so it finds every Normal Mode
    // row, and it starts one Global label.
    const input = await openAndType('n')

    await waitFor(() => expect(selected()).toBe('global:create_node_in_active_panel'))
    expect(headings()).toEqual(['Global', 'Normal Mode'])
    fireEvent.keyDown(input, {key: 'Enter'})
    expect(state.ran).toEqual(['create_node_in_active_panel'])
  })

  it('does not let a scattered match on a label outrank a match on an id', async () => {
    // "qui" starts the Quick Find id; its letters are also spread over
    // "query statistics".
    await openAndType('qui')

    await waitFor(() => expect(shown()).toEqual(['global:quick_find', 'global:rebuild_query_stats']))
  })

  it('orders rows no label matches by the match on their whole text', async () => {
    await openAndType('normal undo')

    await waitFor(() => expect(selected()).toBe('normal-mode:undo'))
  })

  it('puts a group named by the query above one that matches it loosely', async () => {
    // No label matches "Global". Every Global row is found by its context
    // id; one Normal Mode row is found by scattered letters.
    await openAndType('Global')

    await waitFor(() => expect(headings()).toEqual(['Global', 'Normal Mode']))
    expect(shown()).toContain('normal-mode:toggle_collapse')
  })

  it('ignores a space typed after the query', async () => {
    await openAndType('Open preferences ')

    await waitFor(() => expect(selected()).toBe('global:open_preferences'))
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
    const input = await openAndType('Manage')
    await waitFor(() => expect(headings()).toEqual(['Global', 'Normal Mode']))

    fireEvent.change(input, {target: {value: 'collapse'}})

    await waitFor(() => expect(selected()).toBe('normal-mode:collapse_into_parent'))
    expect(headings()).toEqual(['Normal Mode', 'Global'])
  })

  it('drops a group with no matching row', async () => {
    await openAndType('preferences')

    await waitFor(() => expect(shown()).toEqual(['global:open_preferences']))
    expect(headings()).toEqual(['Global'])
  })

  it('finds a row by an id its label does not spell out', async () => {
    await openAndType('quick')

    await waitFor(() => expect(shown()).toEqual(['global:quick_find']))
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

describe('rankGroups', () => {
  it('puts a whole label above a longer label that starts with it', () => {
    // No two core commands are related this way, so these rows are made up.
    const row = (value: string, label: string) => ({value, label, keywords: []})
    const groups = [
      {items: [row('zoom_to_root', 'Zoom out to the root')]},
      {items: [row('zoom_out', 'Zoom out')]},
    ]

    const ranked = rankGroups(groups, 'zoom out')

    expect(ranked.map(group => group.items[0].label)).toEqual(['Zoom out', 'Zoom out to the root'])
  })
})

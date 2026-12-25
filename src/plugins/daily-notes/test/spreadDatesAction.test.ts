// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import type { Block } from '@/data/block'
import type { MultiSelectModeDependencies } from '@/shortcuts/types'
import { spreadBlockDates } from '../spreadBlockDates.ts'
import { spreadBlockDatesAction } from '../spreadDatesAction.ts'

const dialog = vi.hoisted(() => ({whileOpen: () => {}}))
vi.mock('@/utils/dialogs.js', () => ({
  openDialog: async () => { dialog.whileOpen(); return {days: 7} },
}))
vi.mock('../spreadBlockDates.ts', () => ({
  spreadBlockDates: vi.fn(async () => ({eligible: 0, updated: 0, skipped: 0})),
}))
vi.mock('@/utils/toast.js', () => ({showError: vi.fn(), showSuccess: vi.fn()}))

const selectedBlocks = ['a', 'b'].map(id => ({id, repo: {facetRuntime: {}}}) as unknown as Block)
const run = (trigger: CustomEvent) =>
  spreadBlockDatesAction.handler({selectedBlocks} as unknown as MultiSelectModeDependencies, trigger)
const spreadIds = () => vi.mocked(spreadBlockDates).mock.calls.map(([, blocks]) => blocks.map(block => block.id))
beforeEach(() => { vi.mocked(spreadBlockDates).mockClear(); dialog.whileOpen = () => {} })

it('leaves out a block that became a record while the dialog was open', async () => {
  let allowed = ['a', 'b']
  dialog.whileOpen = () => { allowed = ['b'] }
  await run(new CustomEvent('group-header', {detail: {allowed: {load: async () => allowed}}}))

  expect(spreadIds()).toEqual([['b']])
})

it('spreads every block the user selected', async () => {
  await run(new CustomEvent('command-palette'))

  expect(spreadIds()).toEqual([['a', 'b']])
})

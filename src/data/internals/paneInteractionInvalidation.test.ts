// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { KERNEL_ROW_BEYOND_PANE_INTERACTION_CHANNEL, type ChangeSnapshot, type ChangeSnapshotSide } from '@/data/invalidation'
import { focusedBlockLocationProp, scrollTopProp, topLevelBlockIdProp } from '@/data/properties'
import {
  isPaneInteractionOnlyChange,
  paneInteractionInvalidationRule,
} from './paneInteractionInvalidation'

const row = (patch: Partial<ChangeSnapshotSide> = {}): ChangeSnapshotSide => ({
  id: 'panel',
  workspaceId: 'ws',
  parentId: 'session',
  orderKey: 'a0',
  content: 'page',
  deleted: false,
  updatedAt: 1,
  userUpdatedAt: 1,
  properties: {
    [topLevelBlockIdProp.name]: 'page',
    [focusedBlockLocationProp.name]: {blockId: 'a', renderScopeId: 's'},
  },
  ...patch,
})

const withProps = (properties: Record<string, unknown>): ChangeSnapshotSide =>
  row({properties: {...row().properties, ...properties}, updatedAt: 2, userUpdatedAt: 2})

const change = (before: ChangeSnapshotSide | null, after: ChangeSnapshotSide | null): ChangeSnapshot => ({before, after})

describe('isPaneInteractionOnlyChange', () => {
  it('a write confined to pane-interaction properties and write stamps', () => {
    expect(isPaneInteractionOnlyChange(change(row(), withProps({
      [focusedBlockLocationProp.name]: {blockId: 'b', renderScopeId: 's'},
      [scrollTopProp.name]: 40,
    })))).toBe(true)
  })

  it('a write that moved only write stamps', () => {
    expect(isPaneInteractionOnlyChange(change(row(), row({updatedAt: 2, userUpdatedAt: 2})))).toBe(false)
  })

  it('a created or hard-deleted row', () => {
    expect(isPaneInteractionOnlyChange(change(null, row()))).toBe(false)
    expect(isPaneInteractionOnlyChange(change(row(), null))).toBe(false)
  })

  it('a change to any other column', () => {
    const scrolled = withProps({[scrollTopProp.name]: 40})
    expect(isPaneInteractionOnlyChange(change(row(), {...scrolled, deleted: true}))).toBe(false)
    expect(isPaneInteractionOnlyChange(change(row(), {...scrolled, orderKey: 'a1'}))).toBe(false)
  })

  it('a change to any other property, including one present on one side only', () => {
    const scroll = {[scrollTopProp.name]: 40}
    expect(isPaneInteractionOnlyChange(change(row(), withProps({...scroll, [topLevelBlockIdProp.name]: 'other'})))).toBe(false)
    expect(isPaneInteractionOnlyChange(change(row(), withProps({...scroll, panelMaximized: true})))).toBe(false)
  })
})

describe('paneInteractionInvalidationRule', () => {
  it('emits each changed row except the pane-interaction-only ones', () => {
    const emitted: [string, string][] = []
    paneInteractionInvalidationRule.collectFromSnapshots!(new Map([
      ['focused', change(row(), withProps({[scrollTopProp.name]: 40}))],
      ['moved', change(row(), {...withProps({[scrollTopProp.name]: 40}), parentId: 'other'})],
    ]), (channel, key) => emitted.push([channel, key]), 'tx')
    expect(emitted).toEqual([[KERNEL_ROW_BEYOND_PANE_INTERACTION_CHANNEL, 'moved']])
  })
})

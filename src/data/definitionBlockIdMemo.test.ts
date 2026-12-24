// @vitest-environment node
import {expect, it, vi} from 'vitest'
import {propertyDefinitionBlockId, typeDefinitionBlockId} from '@/data/definitionSeeds'
import {derivedBlockId} from '@/data/derivedIds'

vi.mock('@/data/derivedIds', {spy: true})

it('hashes each (workspace, seed key) once and keeps the pairs apart', () => {
  const ids = () => [
    propertyDefinitionBlockId('ws-a', 'system:memo/property/one'),
    propertyDefinitionBlockId('ws-a', 'system:memo/property/two'),
    propertyDefinitionBlockId('ws-b', 'system:memo/property/one'),
    typeDefinitionBlockId('ws-a', 'system:memo/type/one'),
  ]
  vi.mocked(derivedBlockId).mockClear()
  const first = ids()
  expect(new Set(first).size).toBe(4)
  expect(derivedBlockId).toHaveBeenCalledTimes(4)
  expect(ids()).toEqual(first)
  expect(derivedBlockId).toHaveBeenCalledTimes(4)
})

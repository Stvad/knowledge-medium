// @vitest-environment happy-dom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Block } from '@/data/block'
import { __resetLazyMountCachesForTesting } from '@/components/util/LazyViewportMount'
import {
  __resetLazyMountRegistryForTesting,
  lazyBlockCacheKey,
  requestLazyMount,
} from '@/components/util/lazyMountRegistry'
import { LazyBlockEntryList, chunksFromEnd } from '../LazyBlockEntryList.tsx'

vi.mock('../BlockEntry.tsx', () => ({ENTRY_ESTIMATED_HEIGHT_PX: 96, ENTRY_OVERSCAN_PX: 600}))

/** Entries never near the screen: only what is asked for mounts. */
class FarAwayObserver {
  observe = () => {}
  disconnect = () => {}
}

const blocks = (from: number, to: number): Block[] =>
  Array.from({length: to - from}, (_, index) => ({id: `b${from + index}`}) as Block)

const mounts: string[] = []
const Entry = ({id}: {id: string}) => <span data-entry={id} ref={el => { if (el) mounts.push(id) }}/>

const list = (shown: Block[]) => (
  <LazyBlockEntryList blocks={shown} listKey="test" className="" renderEntry={block => <Entry key={block.id} id={block.id}/>}/>
)
const shownIds = () => [...document.querySelectorAll<HTMLElement>('[data-entry]')].map(el => el.dataset.entry)

beforeEach(() => { vi.stubGlobal('IntersectionObserver', FarAwayObserver) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  mounts.length = 0
  __resetLazyMountRegistryForTesting()
  __resetLazyMountCachesForTesting()
})

describe('chunksFromEnd', () => {
  it('keeps every item in order, and chunks nothing until the head would reach twice the size', () => {
    for (const length of [0, 1, 99, 100, 199, 200, 201, 299, 300, 1234]) {
      const items = Array.from({length}, (_, index) => index)
      const {head, tail} = chunksFromEnd(items, 100)
      expect([...head, ...tail.flat()]).toEqual(items)
      expect(head.length).toBeLessThan(200)
      expect(tail.every(chunk => chunk.length === 100)).toBe(true)
      expect(tail.length > 0).toBe(length >= 200)
    }
  })
})

describe('LazyBlockEntryList', () => {
  it('renders the head, and one placeholder for each hundred after it', () => {
    render(list(blocks(0, 1050)))
    expect(shownIds()).toHaveLength(150)
    expect(document.querySelectorAll('[data-lazy-block-id]')).toHaveLength(9)
  })

  it('mounts the chunk that holds a wanted block, and no other', () => {
    render(list(blocks(0, 1050)))
    act(() => { requestLazyMount(lazyBlockCacheKey('b777')) })
    expect(shownIds()).toHaveLength(250)
    expect(shownIds()).toContain('b777')
  })

  it('leaves a mounted chunk alone when an entry arrives at the head', () => {
    const view = render(list(blocks(1, 1050)))
    act(() => { requestLazyMount(lazyBlockCacheKey('b777')) })
    mounts.length = 0
    const entry = document.querySelector('[data-entry="b777"]')

    view.rerender(list(blocks(0, 1050)))

    expect(shownIds()[0]).toBe('b0')
    expect(document.querySelector('[data-entry="b777"]')).toBe(entry)
  })
})

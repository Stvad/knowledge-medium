// @vitest-environment happy-dom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Block } from '@/data/block'
import { __resetLazyMountCachesForTesting } from '@/components/util/LazyViewportMount'
import { measuredHeights, onScreenWhenLeft } from '@/components/util/lazyMountMemory'
import {
  __resetLazyMountRegistryForTesting,
  lazyBlockCacheKey,
  requestLazyMount,
} from '@/components/util/lazyMountRegistry'
import { LazyBlockEntryList } from '../LazyBlockEntryList.tsx'
import { entryCacheKey } from '../entryPlacement.ts'

vi.mock('../BlockEntry.tsx', () => ({
  LazyBlockEntry: ({block}: {block: Block}) => <span data-entry={block.id}/>,
}))

class TestObserver {
  static latest: TestObserver | undefined
  readonly observed: Element[] = []
  constructor(readonly callback: IntersectionObserverCallback) { TestObserver.latest = this }
  observe(element: Element) { this.observed.push(element) }
  disconnect() {}
  reach(id: string) {
    const target = this.observed.find(element => (element as HTMLElement).dataset.lazyBlockId === id)!
    this.callback([{isIntersecting: true, target} as unknown as IntersectionObserverEntry], this as never)
  }
}

const blocks = (from: number, to: number): Block[] =>
  Array.from({length: to - from}, (_, index) => ({id: `b${from + index}`}) as Block)
const scopeIdOf = () => 'scope'
const list = (shown: Block[]) => <LazyBlockEntryList blocks={shown} className="" scopeIdOf={scopeIdOf}/>
const entries = () => [...document.querySelectorAll<HTMLElement>('[data-entry]')].map(element => element.dataset.entry!)
const entry = (id: string) => document.querySelector(`[data-entry="${id}"]`)
/** Every row in order, entered or waiting: what range selection reads. */
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-entry], [data-lazy-block-id]')]
  .map(element => element.dataset.entry ?? element.dataset.lazyBlockId!)

beforeEach(() => { vi.stubGlobal('IntersectionObserver', TestObserver) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  TestObserver.latest = undefined
  __resetLazyMountRegistryForTesting()
  __resetLazyMountCachesForTesting()
})

describe('LazyBlockEntryList', () => {
  it('starts with a hundred entries, and a slot in its place for every other block', () => {
    const shown = blocks(0, 350)
    render(list(shown))
    expect(entries()).toEqual(shown.slice(0, 100).map(block => block.id))
    expect(rows()).toEqual(shown.map(block => block.id))
  })

  it('turns a slot into an entry when it nears the screen, or when its block is wanted', () => {
    render(list(blocks(0, 350)))
    act(() => { TestObserver.latest!.reach('b200') })
    act(() => { requestLazyMount(lazyBlockCacheKey('b300')) })
    expect(entries().slice(100)).toEqual(['b200', 'b300'])
  })

  it('enters a block that was wanted before the list had it', () => {
    requestLazyMount(lazyBlockCacheKey('b300'))
    render(list(blocks(0, 350)))
    expect(entries()).toContain('b300')
  })

  it('has no slot for a block that arrives in a short list', () => {
    const view = render(list(blocks(0, 20)))
    view.rerender(list(blocks(0, 21)))
    expect(entries()).toContain('b20')
  })

  it('comes back with the entries that were on screen, and the heights it knows', () => {
    onScreenWhenLeft.add(entryCacheKey('scope', 'b250'))
    measuredHeights.set(entryCacheKey('scope', 'b251'), 40)
    render(list(blocks(0, 350)))
    expect(entries().slice(100)).toEqual(['b250'])
    const height = (id: string) => document.querySelector<HTMLElement>(`[data-lazy-block-id="${id}"]`)!.style.height
    expect([height('b251'), height('b252')]).toEqual(['40px', '96px'])
  })

  it('leaves every entry alone when the list changes around it', () => {
    const view = render(list(blocks(10, 350)))
    act(() => { TestObserver.latest!.reach('b200') })
    const [atEdge, deep] = [entry('b109'), entry('b200')]

    // One more at the head, an older one in the middle, and one gone.
    const changed = [...blocks(9, 150), {id: 'older'} as Block, ...blocks(151, 350)]
    view.rerender(list(changed))

    expect(rows()).toEqual(changed.map(block => block.id))
    expect(entry('b109')).toBe(atEdge)
    expect(entry('b200')).toBe(deep)
    expect(entries()).not.toContain('older')
  })
})

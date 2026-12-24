// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ContextMenuContent, ContextMenuItem, useDeferredContextMenu } from './context-menu'

const LONG_PRESS_MS = 700

function Target({name, disabled}: {name: string; disabled?: boolean}) {
  const {triggerProps, menu} = useDeferredContextMenu(
    <ContextMenuContent><ContextMenuItem>Item of {name}</ContextMenuItem></ContextMenuContent>,
    {disabled},
  )
  return <><a href="#target" {...triggerProps}>{name}</a>{menu}</>
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('adds no document listener for a menu nobody has used', () => {
  const listen = vi.spyOn(document, 'addEventListener')
  render(<Target name="warm up"/>)
  listen.mockClear()

  render(<>{Array.from({length: 20}, (_, i) => <Target key={i} name={`target ${i}`}/>)}</>)
  fireEvent.keyDown(document.body, {key: 'a'})

  const menuEvents = listen.mock.calls.map(([type]) => type).filter(type => /^(key|pointer)/.test(type))
  expect(menuEvents).toEqual([])
})

it('opens the menu of the element that was right-clicked, in place of the browser\'s', () => {
  render(<><Target name="one"/><Target name="two"/></>)
  const target = screen.getByText('two')

  expect(fireEvent.contextMenu(target)).toBe(false)

  expect(screen.getByRole('menuitem')).toHaveTextContent('Item of two')
  expect(screen.getByText('two')).toBe(target)
})

it('puts the first item in focus when the menu key opens the menu', () => {
  render(<Target name="one"/>)
  const target = screen.getByText('one')
  act(() => target.focus())

  fireEvent.keyDown(target, {key: 'ContextMenu'})
  fireEvent.contextMenu(target)

  expect(screen.getByRole('menuitem')).toHaveFocus()
})

it('leaves the browser its menu while disabled', () => {
  render(<Target name="one" disabled/>)
  expect(fireEvent.contextMenu(screen.getByText('one'))).toBe(true)
  expect(screen.queryByRole('menuitem')).toBeNull()
})

it('adds no document listener for a disabled menu that was pressed and focused', () => {
  render(<Target name="one" disabled/>)
  const target = screen.getByText('one')
  fireEvent.pointerDown(target)
  act(() => target.focus())
  const listen = vi.spyOn(document, 'addEventListener')
  fireEvent.keyDown(document.body, {key: 'a'})
  expect(listen).not.toHaveBeenCalled()
})

describe('on touch', () => {
  beforeEach(() => { vi.useFakeTimers() })
  const press = (target: Element) =>
    fireEvent.pointerDown(target, {pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 10})
  const hold = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

  it('opens on the first long press', () => {
    render(<Target name="one"/>)
    press(screen.getByText('one'))
    hold(LONG_PRESS_MS)
    expect(screen.getByRole('menuitem')).toBeInTheDocument()
  })

  it.each(['pointerMove', 'pointerUp', 'pointerCancel'] as const)('gives the press up on %s', event => {
    render(<Target name="one"/>)
    const target = screen.getByText('one')
    press(target)
    fireEvent[event](target, {pointerType: 'touch', pointerId: 1})
    hold(LONG_PRESS_MS)
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('gives the press up when it is disabled under it', () => {
    const {rerender} = render(<Target name="one"/>)
    press(screen.getByText('one'))
    rerender(<Target name="one" disabled/>)
    hold(LONG_PRESS_MS)
    expect(screen.queryByRole('menuitem')).toBeNull()
  })
})

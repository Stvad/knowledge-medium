// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SinceField } from '../SinceField.tsx'

afterEach(cleanup)

it('keeps a half-typed year on screen, and reports the day once it is usable', () => {
  const onChange = vi.fn()
  render(<SinceField since="2026-03-15" today="2026-12-23" disabled={false} onChange={onChange}/>)
  const input = screen.getByLabelText<HTMLInputElement>('since')

  fireEvent.change(input, {target: {value: '0202-03-15'}})
  expect(input.value).toBe('0202-03-15')
  expect(onChange).not.toHaveBeenCalled()

  fireEvent.change(input, {target: {value: '2025-03-15'}})
  expect(onChange.mock.calls).toEqual([['2025-03-15']])
})

it('goes back to the stored day when left half-typed', () => {
  render(<SinceField since="2026-03-15" today="2026-12-23" disabled={false} onChange={() => {}}/>)
  const input = screen.getByLabelText<HTMLInputElement>('since')

  fireEvent.change(input, {target: {value: '0202-03-15'}})
  fireEvent.blur(input)
  expect(input.value).toBe('2026-03-15')
})

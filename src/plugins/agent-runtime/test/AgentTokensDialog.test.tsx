// @vitest-environment happy-dom
import {cleanup, fireEvent, render, screen} from '@testing-library/react'
import {afterEach, expect, it, vi} from 'vitest'
import {AgentTokensDialog} from '../AgentTokensDialog.tsx'
import {agentTokenStore} from '../tokens.ts'

vi.mock('@/context/repo.js', () => ({useRepo: () => ({user: {id: 'user-1'}})}))

afterEach(() => {
  cleanup()
  localStorage.clear()
})

it('never puts a new token inside a command, where other local accounts could read it', () => {
  render(<AgentTokensDialog cancel={() => {}} resolve={() => {}}/>)
  fireEvent.click(screen.getByRole('button', {name: 'Generate'}))

  const [{token}] = agentTokenStore.list('user-1')
  const codes = [...document.querySelectorAll('code')].map(code => code.textContent)
  expect(codes).toContain(token)
  expect(codes).toContain('pnpm agent connect')
  expect(codes.filter(code => code !== token && code?.includes(token))).toEqual([])
})

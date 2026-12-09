// @vitest-environment happy-dom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { changeSummary, SourceReview } from './SourceReview.tsx'

describe('SourceReview', () => {
  it('makes hidden characters in the code visible', () => {
    render(<SourceReview code={`const a = 'x${String.fromCodePoint(0x202E)}y'\n\tdone()`}/>)
    const shown = screen.getByTestId('source-review').textContent
    expect(shown).toContain('⟨U+202E⟩')
    expect(shown).not.toContain('⟨U+0009⟩')
  })

  it('shows lines added since the approved version', () => {
    render(<SourceReview original={'one\ntwo'} code={'one\ntwo\nthree()'}/>)
    const changed = [...screen.getByTestId('source-review').querySelectorAll('.cm-changedLine')].map(line => line.textContent)
    expect(changed).toContain('three()')
  })
})

describe('changeSummary', () => {
  it('counts the separate places that changed', () => {
    expect(changeSummary('a\nb\nc\nd\ne', 'a\nB\nc\nd\ne\nf')).toMatch(/^2 changes /)
    expect(changeSummary('a\nc', 'a\nb\nc')).toMatch(/^1 change /)
  })
})

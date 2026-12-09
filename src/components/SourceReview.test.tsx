// @vitest-environment happy-dom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { changeCount, SourceReview } from './SourceReview.tsx'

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

describe('changeCount', () => {
  it('counts the separate places that changed', () => {
    expect(changeCount('a\nb\nc\nd\ne', 'a\nB\nc\nd\ne\nf')).toBe(2)
    expect(changeCount('a\nc', 'a\nb\nc')).toBe(1)
  })

  it('stays quick on a full rewrite of a large source', () => {
    const source = (tag: string) => Array.from({length: 3000}, (_, i) => `const ${tag}${i} = compute(${i}, '${tag.repeat(20)}')`).join('\n')
    const started = performance.now()
    expect(changeCount(source('a'), source('b'))).toBeGreaterThan(0)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

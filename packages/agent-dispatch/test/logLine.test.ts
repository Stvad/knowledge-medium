import {describe, expect, it} from 'vitest'
import {formatLogLine} from '../src/logLine'

const at = new Date('2026-01-02T03:04:05.000Z')

describe('formatLogLine', () => {
  it.each([
    ['a newline', 'a\nb', 'a\\x0ab'],
    ['ESC', 'a\u001b[2Jb', 'a\\x1b[2Jb'],
    ['DEL', 'a\u007fb', 'a\\x7fb'],
    ['a C1 control', 'a\u009b2Jb', 'a\\x9b2Jb'],
  ])('writes %s as a visible escape', (_label, message, visible) => {
    expect(formatLogLine(at, message)).toBe(`2026-01-02T03:04:05.000Z ${visible}\n`)
  })

  it('leaves other text alone', () => {
    expect(formatLogLine(at, 'née · 日本 🙂 "x"')).toBe('2026-01-02T03:04:05.000Z née · 日本 🙂 "x"\n')
  })
})

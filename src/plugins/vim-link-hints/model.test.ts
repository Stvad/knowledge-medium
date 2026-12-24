// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ActionContextTypes, type ActionConfig } from '@/shortcuts/types.js'
import { boundPresses, hintLetters } from './model.ts'

describe('hintLetters', () => {
  // tinykeys compiles a `(regex)` key with the `v` flag, which changes what
  // the source matches.
  it('reads a regex key the way the dispatcher compiles it', () => {
    const action: ActionConfig = {
      id: 'set-notation',
      description: 'set-notation',
      context: ActionContextTypes.NORMAL_MODE,
      handler: () => {},
      defaultBinding: {keys: '([[a-d]--[b]])'},
    }
    const letters = hintLetters(boundPresses([action], new Set([ActionContextTypes.NORMAL_MODE])))

    expect(letters).toBe('befghijklmnopqrstuvwxyz')
  })
})

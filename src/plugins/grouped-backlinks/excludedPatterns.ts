import { RE2JS } from 're2js'

/** An excluded-label pattern is synced text any member can write, tested
 *  against labels any member can write, so it runs on RE2, whose matching time
 *  is linear in the label. Never hand one to `RegExp` to match with: its
 *  backtracking can take a short pattern and label exponential time.
 *
 *  Patterns are written in JavaScript syntax; parsing one as a `RegExp` keeps
 *  what is valid the same, and runs nothing. Throws for a pattern that is
 *  invalid, or that RE2 has no form of: lookaround and backreferences. */
const compile = (pattern: string): RE2JS => RE2JS.compile(RE2JS.translateRegExp(new RegExp(pattern)))

/** The patterns that can run. The others exclude nothing. */
export const compileExcludedPatterns = (patterns: readonly string[]): RE2JS[] =>
  patterns.flatMap(pattern => {
    try {
      return [compile(pattern)]
    } catch {
      return []
    }
  })

/** Why `pattern` excludes nothing, or null if it is active. */
export const inactivePatternReason = (pattern: string): string | null => {
  try {
    compile(pattern)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid pattern'
  }
}

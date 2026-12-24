// @vitest-environment happy-dom
/** The tutorial and handbook tell people which keys to press and which commands
 *  to run. This holds those claims against the actions the app really registers. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { actionsFacet } from '@/extensions/core.js'
import { staticAppExtensions } from '@/extensions/staticAppExtensions.js'
import { resolveAppRuntimeSync } from '@/facets/resolveAppRuntime.js'
import { getActionKeyHint } from '@/shortcuts/actionKeyHints.js'
import { toChordArray } from '@/shortcuts/canonicalizeChord.js'
import { formatChord } from '@/shortcuts/formatChord.js'
import type { ActionConfig } from '@/shortcuts/types.js'
import * as platform from '@/utils/platform.js'
import { cheatSheetTabs } from '../documents/cheatSheet'
import { stepById, STEPS } from '../lessons'
import { exampleExtensionsOutline, handbookOutline, tutorialOutline, type TutorialNode } from '../outline'

let shared: TestDb
let actions: readonly ActionConfig[]
let defaultActions: readonly ActionConfig[]
beforeAll(async () => {
  // The prose is written for a Mac.
  vi.spyOn(platform, 'isMacPlatform').mockReturnValue(true)
  shared = await createTestDb()
  const {repo} = createTestRepo({db: shared.db})
  const actionsWith = (overrides: Map<string, boolean>) =>
    resolveAppRuntimeSync(staticAppExtensions({repo}), {overrides, safeMode: false}).read(actionsFacet)
  defaultActions = actionsWith(new Map())
  // Vim mode is off by default, and the handbook covers it.
  actions = actionsWith(new Map([['system:vim-normal-mode', true]]))
})
afterAll(async () => { vi.restoreAllMocks(); await shared.cleanup() })

const textsIn = (nodes: readonly TutorialNode[]): string[] =>
  nodes.flatMap(node => [node.content, ...textsIn(node.children ?? [])])

const prose = [...textsIn(tutorialOutline()), ...textsIn(handbookOutline()), ...textsIn(exampleExtensionsOutline())]
  .filter(text => !text.startsWith('<!doctype') && !text.includes('import '))
const cheatSheet = [...cheatSheetTabs('default'), ...cheatSheetTabs('vim')].flatMap(tab => tab.rows.map(([, keys]) => keys))

/** Every backticked chord that starts with a modifier, as `Cmd+Shift+L`. */
const chordsIn = (texts: readonly string[]): string[] =>
  [...new Set(texts.flatMap(text => [...text.matchAll(/`((?:Cmd|Ctrl|Shift|Alt)\+[^`\s]+)`|`` ((?:Cmd|Ctrl)\+\S+) ``/g)].map(m => m[1] ?? m[2])))]

/** Handled by the browser or editor, or a key inside one screen, not an action. */
const NOT_ACTIONS = new Set(['Shift+Alt', 'Cmd+C', 'Cmd+V', 'Cmd+Shift+V', 'Shift+Enter', 'Shift+Alt+Enter'])
/** Defined by the seeded example extension the text is about. */
const EXAMPLE_CHORDS = new Set(['Cmd+Shift+U', 'Cmd+Shift+E'])

const GLYPHS: Record<string, string> = {Cmd: '⌘', Ctrl: '⌃', Shift: '⇧', Alt: '⌥', Up: '↑', Down: '↓', Tab: '⇥', Enter: '⏎'}
/** Modifier order and case differ between prose and bindings. */
const normal = (chord: string) => [...chord].map(c => c.toLowerCase()).sort().join('')
const glyphs = (written: string) => written.split(/\+(?=.)/).map(key => GLYPHS[key] ?? key).join('')

describe('what the tutorial and handbook claim', () => {
  it('gives every step a shortcut that exists', () => {
    for (const id of Object.keys(STEPS)) {
      for (const key of stepById(id)!.keys ?? []) {
        expect(getActionKeyHint(actions, key.context, key.action), `${id}: ${key.action}`).toBeTruthy()
      }
    }
  })

  it('keeps the vim hint from everyone without vim mode, and only that one', () => {
    const hidden = Object.keys(STEPS).flatMap(id => (stepById(id)!.keys ?? [])
      .filter(key => !getActionKeyHint(defaultActions, key.context, key.action)).map(key => key.action))
    expect(new Set(hidden)).toEqual(new Set(['enter_edit_mode']))
  })

  it('writes only chords that some action is bound to', () => {
    const bound = new Set(actions.flatMap(action => toChordArray(action.defaultBinding?.keys ?? [])).map(c => normal(formatChord(c))))
    const chords = chordsIn([...prose, ...cheatSheet]).filter(chord => !NOT_ACTIONS.has(chord) && !EXAMPLE_CHORDS.has(chord))
    expect(chords.length).toBeGreaterThan(30)
    expect(chords.filter(chord => !bound.has(normal(glyphs(chord))))).toEqual([])
  })

  it('names only commands that exist where it says to run one', () => {
    const commands = [...new Set(prose.flatMap(text =>
      [...text.matchAll(/\b[Rr]un \*\*([^*]+)\*\*/g)].map(m => m[1])))]
    expect(commands.length).toBeGreaterThan(8)
    const descriptions = new Set(actions.map(action => action.description))
    expect(commands.filter(command => !descriptions.has(command))).toEqual([])
  })
})

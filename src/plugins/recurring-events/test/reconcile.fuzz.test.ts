// @vitest-environment node
/**
 * Fuzz: the daily pass (`reconcile.ts`) between a person's edits, held to the
 * cases in docs/recurring-events.md. What the person did is the generator's own
 * bookkeeping, and the day a rule names comes from `ruleOracle.ts`.
 * See `src/test/fuzz.ts` for tiers and `docs/fuzzing.md` for conventions.
 *
 * The generated cases drag lines to another page. Dragging one under another is
 * the last test's.
 */
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ChangeScope, propertyValue, type BlockData, type Tx } from '@/data/api'
import { parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { deleteBlock, restoreBlock } from '@/data/mutators'
import { hasBlockType } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { safeDecodeRowProperty } from '@/data/rowProperty'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { seedWorkspaceRow, storeWorkspaceKey, stubLocalStorage } from '@/data/test/e2eeFixtures'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { createTypedChild } from '@/data/typedRecords'
import { setModePin } from '@/sync/keys/modePin'
import { dailyNoteTitle } from '@/plugins/daily-notes/dailyNotes'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension'
import { referencesDataExtension } from '@/plugins/references/dataExtension'
import { todoDataExtension } from '@/plugins/todo/dataExtension'
import { statusProp, TODO_TYPE } from '@/plugins/todo/schema'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { recurringEventsDataExtension } from '../dataExtension.ts'
import { reconcileEvent } from '../reconcile.ts'
import { noticeDaysProp, OCCURRENCE_TYPE, RECURRING_EVENT_TYPE, ruleProp, writtenDayProp } from '../schema.ts'
import { firstDayFrom, plusDays, ruleText, type RuleSpec } from './ruleOracle.ts'

const WS = 'ws-recurring'
const PAGE = 'page'
const OTHER_PAGE = 'other'
const FIRST_TODAY = '2027-01-10'
const APPENDED = ' dinner'

const RULES: RuleSpec[] = [
  {kind: 'weekly', weekday: 2},
  {kind: 'weekly', weekday: 4},
  {kind: 'monthly', day: 1},
  {kind: 'monthly', day: 31},
  {kind: 'yearly', month: 2, day: 12},
  {kind: 'every', count: 3, unit: 'day', from: '2027-01-01'},
  {kind: 'unreadable', text: 'sometime in spring'},
]

/** Every day a case can reach, by the title a line links it as. */
const DAY_OF_TITLE = new Map(Array.from({length: 365 * 8}, (_, i) => plusDays('2026-01-01', i))
  .map(day => [dailyNoteTitle(day), day]))
const link = (day: string) => `[[${dailyNoteTitle(day)}]]`
const linkedDay = (content: string): string | undefined =>
  DAY_OF_TITLE.get(/\[\[([^\]]+)\]\]/.exec(content)?.[1] ?? '')
const writtenDay = (row: BlockData): string | undefined =>
  safeDecodeRowProperty(row, writtenDayProp)?.toISOString().slice(0, 10)
const isOccurrence = (row: BlockData) => hasBlockType(row, OCCURRENCE_TYPE)
const isReminder = (row: BlockData) => writtenDay(row) !== undefined && !isOccurrence(row)

const pick = fc.nat(11)
const otherRule = fc.integer({min: 1, max: RULES.length - 1})
const opArb = fc.oneof(
  // `first`: what happens to the app's line just before the rule changes.
  {weight: 4, arbitrary: fc.record({
    op: fc.constant('rule' as const), shift: otherRule,
    first: fc.constantFrom('nothing' as const, 'its day comes' as const, 'it is checked off' as const),
  })},
  // Skip one occurrence, then change the rule and change it back.
  {weight: 2, arbitrary: fc.record({op: fc.constant('skip' as const), shift: otherRule})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('notice' as const), days: fc.constantFrom(undefined, 0, 3, 14, 40)})},
  // A day back is another device's clock behind this one's.
  {weight: 5, arbitrary: fc.record({op: fc.constant('days' as const), by: fc.constantFrom(-1, 1, 2, 7, 31)})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('redate' as const), pick, by: fc.integer({min: -3, max: 9})})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('append' as const), pick})},
  {weight: 3, arbitrary: fc.record({op: fc.constant('check' as const), pick})},
  {weight: 2, arbitrary: fc.record({op: fc.constant('delete' as const), pick})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('restore' as const), pick})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('drag' as const), pick})},
  {weight: 1, arbitrary: fc.record({op: fc.constant('note' as const), pick})},
  // Null: a line by hand for the occurrence after the next one, and then the
  // next one passes.
  {weight: 2, arbitrary: fc.record({op: fc.constant('line' as const), ahead: fc.option(fc.nat(9), {freq: 2})})},
)
const caseArb = fc.record({
  // An encrypted workspace keys its line ids.
  workspace: fc.constantFrom('cells' as const, 'children' as const, 'encrypted' as const),
  rule: fc.nat(RULES.length - 2),
  notice: fc.constantFrom(undefined, 3, 14, 14, 40, 40),
  ops: fc.array(opArb, {minLength: 2, maxLength: 12, size: 'max'}),
  seed: fc.integer({min: 1, max: 2 ** 31 - 2}),
})
type Op = Generated['ops'][number] | {op: 'nest'}
type Generated = typeof caseArb extends fc.Arbitrary<infer T> ? T : never
type Case = Omit<Generated, 'ops'> & {ops: Op[]}

/** Cases random runs seldom build, each with a reminder, run ahead of the
 *  generated ones. `rule` indexes `RULES`. */
const EXAMPLES: [Generated][] = ([
  {rule: 0, ops: [{op: 'rule', shift: 1, first: 'its day comes'}]},
  {rule: 0, ops: [{op: 'rule', shift: 1, first: 'it is checked off'}]},
  {rule: 0, ops: [{op: 'skip', shift: 1}]},
  {rule: 0, ops: [{op: 'line', ahead: null}]},
  {rule: 0, ops: [{op: 'redate', pick: 0, by: 4}, {op: 'rule', shift: 1, first: 'nothing'}]},
  // Yearly on Mar 12 to weekly on Friday: Mar 12th 2027 is a Friday.
  {rule: 4, ops: [{op: 'rule', shift: 4, first: 'nothing'}]},
  {workspace: 'encrypted', rule: 0, ops: [{op: 'drag', pick: 0}]},
] satisfies (Pick<Generated, 'rule' | 'ops'> & Partial<Generated>)[])
  .map(c => [{workspace: 'cells', notice: 3, seed: 1, ...c}])

describe('fuzz: recurring events pass', () => {
  let shared: TestDb
  const guard = statefulFuzzGuard()
  beforeAll(async () => { shared = await createTestDb() })
  afterAll(async () => { await shared.cleanup() })

  /** How often each case of the doc came up over the run. */
  const reached = {
    wroteOccurrence: 0,
    redatedOccurrence: 0,
    leftForHandLine: 0,
    leftDeleted: 0,
    wroteReminder: 0,
    movedReminder: 0,
    keptHandledReminder: 0,
    keptTodays: 0,
    keptCheckedOff: 0,
    keptSkipped: 0,
  }

  const runCase = async (c: Case): Promise<void> => {
    await resetTestDb(shared.db)
    if (c.workspace === 'children') {
      await shared.db.execute(
        `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
         VALUES (?, 'ws', 'user', 1, 1, 'none', 'children')`, [WS])
    }
    const {repo}: {repo: Repo} = createTestRepo({
      db: shared.db,
      extensions: [dailyNotesDataExtension, referencesDataExtension, todoDataExtension, recurringEventsDataExtension],
    })
    try {
      if (c.workspace === 'encrypted') {
        stubLocalStorage()
        await seedWorkspaceRow(shared.db, WS, repo.user.id, 'e2ee')
        await storeWorkspaceKey(repo.user.id, WS)
        setModePin(repo.user.id, WS, 'e2ee')
      }
      repo.setActiveWorkspaceId(WS)
      await vi.waitFor(() =>
        expect(repo.propertySchemaResolverFor(WS).resolve(writtenDayProp.name).status).toBe('resolved'))
      const write = <T>(body: (tx: Tx) => Promise<T>) => repo.tx(body, {scope: ChangeScope.BlockDefault})
      for (const id of [PAGE, OTHER_PAGE]) {
        await write(tx => tx.create({id, workspaceId: WS, parentId: null, orderKey: 'a0', content: id}))
      }
      let rule = RULES[c.rule]!
      let notice: number | undefined = c.notice
      let today = FIRST_TODAY
      const event = await write(tx => createTypedChild(repo, tx, {
        parentId: PAGE,
        content: 'birthday',
        types: [RECURRING_EVENT_TYPE],
        properties: [propertyValue(ruleProp, ruleText(rule)), propertyValue(noticeDaysProp, notice)],
      }))

      /** Lines the person checked off. */
      const checked = new Set<string>()
      /** The day each occurrence line was first written for. */
      const firstWritten = new Map<string, string>()
      /** Occurrence lines that have had a reminder: each gets one, for good. */
      const reminded = new Set<string>()

      /** What is on the two pages, deleted blocks too, without property rows.
       *  Linking a day also creates its daily note, which is not here. */
      const outline = async (): Promise<Map<string, BlockData>> => {
        const rows = (await shared.db.getAll<BlockRow>('SELECT * FROM blocks WHERE workspace_id = ? ORDER BY order_key, id', [WS]))
          .map(parseBlockRow)
        const byId = new Map(rows.map(row => [row.id, row]))
        const isProperty = (row: BlockData | undefined): boolean =>
          row !== undefined && (row.isFieldForm === true || isProperty(byId.get(row.parentId ?? '')))
        const onPage = (row: BlockData | undefined): boolean => row !== undefined &&
          (row.id === PAGE || row.id === OTHER_PAGE || onPage(byId.get(row.parentId ?? '')))
        return new Map(rows.filter(row => onPage(row) && !isProperty(row)).map(row => [row.id, row]))
      }
      const liveChildren = (rows: Map<string, BlockData>, parentId: string) =>
        [...rows.values()].filter(row => row.parentId === parentId && !row.deleted)
      const show = (rows: Map<string, BlockData>) => JSON.stringify([...rows.values()].map(row =>
        [row.id.slice(0, 4), row.parentId?.slice(0, 4), row.content, writtenDay(row), row.deleted ? 'deleted' : '']))

      const pass = async (label: string) => {
        const before = await outline()
        await reconcileEvent(repo, event, today)
        await repo.awaitProcessors()
        const after = await outline()
        const day = firstDayFrom(rule, today)
        const why = `${label}: ${ruleText(rule)}, notice ${notice}, today ${today}\n${show(before)}\n${show(after)}`

        const rewritten: BlockData[] = []
        for (const row of before.values()) {
          const now = after.get(row.id)!
          expect([now.parentId, now.deleted], why).toEqual([row.parentId, row.deleted])
          const written = writtenDay(row)
          if (now.content === row.content) {
            expect(writtenDay(now), why).toBe(written)
            continue
          }
          rewritten.push(row)
          // Only a line the app wrote and nobody moved or checked off, and only its date.
          expect(written, why).toBeDefined()
          expect(linkedDay(row.content), why).toBe(written)
          expect(checked.has(row.id), why).toBe(false)
          expect(now.content, why).toBe(row.content.replace(link(written!), link(writtenDay(now)!)))
          if (isOccurrence(row)) {
            expect(written! > today, why).toBe(true)
            expect(writtenDay(now), why).toBe(day)
            expect(firstDayFrom(rule, written!), why).not.toBe(written)
            reached.redatedOccurrence++
          }
        }
        const added = [...after.values()].filter(row => !before.has(row.id))
        for (const row of added) {
          expect(row.content, why).toBe(link(writtenDay(row)!))
          expect(hasBlockType(row, isOccurrence(row) ? OCCURRENCE_TYPE : TODO_TYPE), why).toBe(true)
        }

        for (const row of added.filter(isOccurrence)) {
          // A day is written once, wherever that line is now. Accepted: a line
          // re-dated to the day and then taken away is written again.
          expect([...before.values()].filter(old => isOccurrence(old) && writtenDay(old) === writtenDay(row) &&
            firstWritten.get(old.id) === writtenDay(row)), `written twice: ${why}`).toEqual([])
        }
        const mine = day === null ? [] : liveChildren(after, event)
          .filter(row => isOccurrence(row) && writtenDay(row) === day)
        expect(mine.length, why).toBeLessThanOrEqual(1)
        const line = mine[0]
        /** Lines of another day of the old rule that the pass could mistake for movable. */
        const offRule = liveChildren(before, event).filter(row => isOccurrence(row) && day !== null &&
          firstDayFrom(rule, writtenDay(row) ?? today) !== writtenDay(row) && linkedDay(row.content) === writtenDay(row))
        const skipped = day !== null && [...before.values()].some(row =>
          row.deleted && row.parentId === event && isOccurrence(row) && writtenDay(row) === day)
        if (offRule.some(row => writtenDay(row) === today && !checked.has(row.id))) reached.keptTodays++
        if (offRule.some(row => writtenDay(row)! > today && checked.has(row.id))) reached.keptCheckedOff++
        if (skipped && offRule.some(row => writtenDay(row)! > today && !checked.has(row.id))) reached.keptSkipped++
        // A skipped day is not filled by moving another line onto it.
        if (skipped) expect(rewritten.filter(isOccurrence), why).toEqual([])
        if (!line) {
          expect([added, rewritten], why).toEqual([[], []])
          if (day !== null) {
            const handWritten = liveChildren(after, event).some(row => row.content === link(day))
            const elsewhere = [...after.values()].some(row =>
              isOccurrence(row) && writtenDay(row) === day && (row.deleted || row.parentId !== event))
            expect(handWritten || elsewhere, `no line for ${day}: ${why}`).toBe(true)
            if (handWritten) reached.leftForHandLine++
            else reached.leftDeleted++
          }
        } else {
          if (!before.has(line.id)) reached.wroteOccurrence++
          const old = liveChildren(before, line.id).find(isReminder)
          const now = liveChildren(after, line.id).find(isReminder)
          const planned = notice ? plusDays(day!, -notice) : undefined
          let expected = old && writtenDay(old)
          if (planned !== undefined) {
            if (old) {
              if (linkedDay(old.content) === writtenDay(old) && !checked.has(old.id)) {
                expected = planned > today ? planned : writtenDay(old)! > today ? today : writtenDay(old)
                if (expected !== writtenDay(old)) reached.movedReminder++
              } else reached.keptHandledReminder++
            } else if (day! > today && !reminded.has(line.id)) {
              expected = planned > today ? planned : today
              reached.wroteReminder++
            }
          }
          expect(now && writtenDay(now), `reminder: ${why}`).toBe(expected)
          // The pass writes nothing else.
          expect([...added.map(row => row.id), ...rewritten.map(row => row.id)]
            .filter(id => id !== line.id && id !== now?.id), why).toEqual([])
        }
        for (const row of after.values()) {
          const written = writtenDay(row)
          if (written === undefined) continue
          if (isOccurrence(row)) {
            if (!firstWritten.has(row.id)) firstWritten.set(row.id, written)
          } else if (row.parentId) reminded.add(row.parentId)
        }

        const state = async () => (await shared.db.getAll<BlockRow>('SELECT * FROM blocks ORDER BY id'))
        const settled = await state()
        await reconcileEvent(repo, event, today)
        await repo.awaitProcessors()
        expect(await state(), `a second run wrote: ${why}`).toEqual(settled)
      }

      await pass('first')
      for (const step of c.ops) {
        const rows = await outline()
        const underEvent = (id: string): BlockData[] =>
          liveChildren(rows, id).flatMap(row => [row, ...underEvent(row.id)])
        const lines = underEvent(event)
        const dated = lines.filter(row => linkedDay(row.content) !== undefined)
        const gone = [...rows.values()].filter(row => row.deleted)
        const from = step.op === 'restore' ? gone : step.op === 'redate' ? dated : lines
        const target = 'pick' in step ? from[step.pick % Math.max(1, from.length)] : undefined
        if ('pick' in step && !target) continue
        const next = firstDayFrom(rule, today)
        const nextLine = liveChildren(rows, event)
          .find(row => isOccurrence(row) && writtenDay(row) === next)
        const checkOff = async (id: string) => {
          checked.add(id)
          await write(async tx => {
            await repo.addTypeInTx(tx, id, TODO_TYPE)
            await tx.setProperty(id, statusProp, 'done')
          })
        }
        const setRule = async (to: RuleSpec) => {
          rule = to
          await write(tx => tx.setProperty(event, ruleProp, ruleText(to)))
        }
        const shifted = (by: number) => RULES[(RULES.indexOf(rule) + by) % RULES.length]!
        switch (step.op) {
          // The next occurrence's reminder is deleted, and the earliest line
          // dragged under it.
          case 'nest': {
            const occurrences = liveChildren(rows, event).filter(isOccurrence)
              .sort((a, b) => writtenDay(a)!.localeCompare(writtenDay(b)!))
            const [earliest, latest] = [occurrences[0]!, occurrences.at(-1)!]
            expect(occurrences.length).toBeGreaterThan(1)
            for (const row of liveChildren(rows, latest.id)) await write(tx => tx.run(deleteBlock, {id: row.id}))
            await write(tx => tx.move(earliest.id, {parentId: latest.id, orderKey: 'a9'}))
            break
          }
          case 'rule':
            if (step.first === 'its day comes' && next) today = next
            if (step.first === 'it is checked off' && nextLine) await checkOff(nextLine.id)
            await setRule(shifted(step.shift))
            break
          case 'skip': {
            if (!nextLine) continue
            const kept = rule
            await write(tx => tx.run(deleteBlock, {id: nextLine.id}))
            await setRule(shifted(step.shift))
            await repo.awaitProcessors()
            await pass('the other rule')
            await setRule(kept)
            break
          }
          case 'notice':
            notice = step.days
            await write(tx => tx.setProperty(event, noticeDaysProp, step.days))
            break
          case 'days': today = plusDays(today, step.by); break
          case 'redate':
            await write(tx => tx.update(target!.id, {content: target!.content
              .replace(link(linkedDay(target!.content)!), link(plusDays(today, step.by)))}))
            break
          case 'append': await write(tx => tx.update(target!.id, {content: `${target!.content}${APPENDED}`})); break
          case 'check': await checkOff(target!.id); break
          case 'delete': await write(tx => tx.run(deleteBlock, {id: target!.id})); break
          case 'restore':
            // Only under a live parent, as the app's undo and trash do.
            if (target!.parentId && rows.get(target!.parentId)?.deleted) continue
            await write(tx => tx.run(restoreBlock, {id: target!.id}))
            break
          case 'drag': await write(tx => tx.move(target!.id, {parentId: OTHER_PAGE, orderKey: 'a9'})); break
          case 'note':
            await write(tx => createTypedChild(repo, tx, {parentId: target!.id, content: 'a note', types: []}))
            break
          case 'line': {
            const following = step.ahead === null && next ? firstDayFrom(rule, plusDays(next, 1)) : null
            const day = following ?? plusDays(today, step.ahead ?? 0)
            await write(tx => createTypedChild(repo, tx, {parentId: event, content: link(day), types: []}))
            if (following) today = plusDays(next!, 1)
            break
          }
        }
        await repo.awaitProcessors()
        await pass(JSON.stringify(step))
      }
    } finally {
      await releaseTestRepos([repo])
      vi.unstubAllGlobals()
    }
  }

  it('writes the next day once and leaves what a person did', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, c => guard.run(c.seed, () => runCase(c))),
      {...fuzzParams(EXAMPLES.length + 3), examples: EXAMPLES},
    )
    if (isSmokeTier()) expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())

  // Open: the pass takes any child with a written day for the reminder.
  it.each(['cells', 'children'] as const)(
    'leaves the day of an earlier line dragged under the next one (%s)',
    workspace => guard.run(1, () => runCase({
      workspace, rule: 4, notice: 14, seed: 1,
      // The next year's line has lost its reminder when last year's is put under it.
      ops: [{op: 'days', by: 31}, {op: 'days', by: 31}, {op: 'nest'}],
    })), fuzzTestTimeout())
})

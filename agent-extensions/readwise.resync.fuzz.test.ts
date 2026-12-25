// @vitest-environment happy-dom
//
// Readwise exports a book again whenever anything about it changes, so a sync
// runs over blocks the user has written under, linked to, moved, edited and
// deleted since the last one. Named cases: `readwise.resync.test.ts`.
//
// Three properties, all through the real writer on a real db:
//  1. whatever the user wrote around imported blocks is still there and still
//     reachable, and repeating a sync settles;
//  2. what a synced text holds after a sync, given the user's edits to it —
//     decided by `SYNC_RULE`;
//  3. any payload lands, whatever its strings are.
//
// The oracles are the generator's own record of what the user wrote and what
// was exported, read against the rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { createTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import {
  documentId, highlightId, noteId, openLibrary, sectionId,
  type ExportedBook, type Library,
} from './readwise.testLibrary.ts'

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })
const guard = statefulFuzzGuard()

const withLibrary = (
  {childBacked, prng}: {childBacked: boolean; prng: number},
  body: (library: Library) => Promise<void>,
): Promise<void> => guard.run(prng, async () => {
  const library = await openLibrary(shared, {childBacked})
  try {
    await body(library)
  } finally {
    await releaseTestRepos([library.repo])
  }
})

const settings = {childBacked: fc.boolean(), prng: fc.integer({min: 1, max: 2 ** 30})}

/** Every highlight belongs to one book, as on the service. */
const HIGHLIGHTS_OF = new Map([[1, [11, 12]], [2, [21]]])
const highlightsOf = (book: number): readonly number[] => HIGHLIGHTS_OF.get(book)!

const exported = (
  title: fc.Arbitrary<string>,
  text: fc.Arbitrary<string>,
  note: fc.Arbitrary<string | undefined>,
): fc.Arbitrary<ExportedBook> => fc.constantFrom(1, 1, 2).chain(book => fc.record({
  user_book_id: fc.constant(book),
  title,
  author: fc.constantFrom(undefined, 'Cal', 'Shallow'),
  highlights: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom(...highlightsOf(book)),
      text,
      note,
      tags: fc.constantFrom([], [{name: 'x'}]),
    }),
    {selector: h => h.id, maxLength: 2},
  ),
}))

// ---------------------------------------------------------------------------
// 1. what the user wrote around imported blocks

const FIRST_SYNC = {
  op: 'sync' as const,
  book: {
    user_book_id: 1,
    title: 'Deep Work',
    author: 'Cal',
    highlights: [{id: 11, text: 'one', note: 'my note'}, {id: 12, text: 'two', note: 'other'}],
  },
}

/** The first book again with a note gone from it, the sync that has to mind
 *  what the user put on the note. */
const clearedNotes = fc.constantFrom<number[]>([11], [12], [11, 12]).map(cleared => ({
  op: 'sync' as const,
  book: {
    ...FIRST_SYNC.book,
    highlights: FIRST_SYNC.book.highlights.map(h => cleared.includes(h.id) ? {...h, note: ''} : h),
  },
}))

const surroundings = fc.record({
  ...settings,
  ops: fc.array(fc.oneof(
    {weight: 3, arbitrary: clearedNotes},
    {weight: 2, arbitrary: exported(
      fc.constantFrom('Deep Work', 'Deep Work', 'Shallow', 'Cal'),
      fc.constantFrom('one', 'two', 'about [[Deep Work]]', 'two\nlines'),
      fc.constantFrom(undefined, '', 'my note', 'other'),
    ).map(book => ({op: 'sync' as const, book}))},
    {weight: 4, arbitrary: fc.record({
      op: fc.constant('write' as const),
      under: fc.nat(30),
      linksTo: fc.option(fc.nat(30), {nil: null}),
    })},
    {weight: 1, arbitrary: fc.record({op: fc.constant('edit' as const), id: fc.nat(30)})},
    {weight: 2, arbitrary: fc.record({op: fc.constant('move' as const), id: fc.nat(30), under: fc.nat(30)})},
    {weight: 1, arbitrary: fc.record({op: fc.constant('remove' as const), id: fc.nat(30)})},
  ), {minLength: 4, maxLength: 7}).map(ops => [FIRST_SYNC, ...ops]),
})

/** Notes several times over: writing under and linking to them is what matters most. */
const IMPORTED = [...HIGHLIGHTS_OF].flatMap(([book, highlights]) => [
  documentId(book), sectionId(book), ...highlights.flatMap(h => [highlightId(h), noteId(h), noteId(h), noteId(h)]),
])

const isDocument = (id: string): boolean => [...HIGHLIGHTS_OF.keys()].some(book => documentId(book) === id)

/** A plain name on purpose. A page whose own title holds a link can come to
 *  hold an alias that is no longer its content, which the sync takes for the
 *  user's and will not give up for a contested title (`renameNeedsNameReleased`). */
const RENAMED = 'Renamed here'

/** NOT COVERED: restoring a synced block whose stored parent is deleted. The
 *  restore keeps the stored parent and is refused, for every caller of
 *  `createOrRestoreTargetBlock`, which owns that rule. */
const restoresUnderDeletedParent = async (library: Library, book: ExportedBook): Promise<boolean> => {
  const rows = await library.rows()
  const isDeleted = new Map(rows.map(row => [row.id, row.deleted === 1]))
  const parentOf = new Map(rows.map(row => [row.id, row.parent_id]))
  // In the order the sync writes, so a parent it has restored by then is live
  // and a note it has cleared by then is not.
  const writes: Array<[id: string, present: boolean]> = [[documentId(book.user_book_id), true]]
  if (book.highlights.length) writes.push([sectionId(book.user_book_id), true])
  for (const h of book.highlights) writes.push([highlightId(h.id), true], [noteId(h.id), Boolean(h.note)])
  return writes.some(([id, present]) => {
    const parent = parentOf.get(id)
    const refused = present && isDeleted.get(id) === true && parent != null && isDeleted.get(parent) === true
    if (isDeleted.has(id)) isDeleted.set(id, !present)
    return refused
  })
}

it('keeps what the user wrote around imported blocks, and repeated syncs settle', async () => {
  const reached = {clearedOverMine: 0, clearedLinked: 0, resyncAfterMove: 0}
  await fc.assert(fc.asyncProperty(surroundings, c => withLibrary(c, async library => {
    const mine = new Map<string, string>()
    const removedByUser = new Set<string>()
    let moved = false
    let lastExport: ExportedBook | null = null

    for (const op of c.ops) {
      const rows = new Map((await library.rows()).map(row => [row.id, row]))
      const live = [...IMPORTED, ...mine.keys()].filter(id => rows.get(id)?.deleted === 0)
      const pick = (n: number): string | undefined => live[n % live.length]
      const ancestors = (id: string): string[] => {
        const parent = rows.get(id)?.parent_id
        return parent ? [parent, ...ancestors(parent)] : []
      }

      if (op.op === 'sync') {
        if (await restoresUnderDeletedParent(library, op.book)) continue
        for (const h of op.book.highlights.filter(h => !h.note && live.includes(noteId(h.id)))) {
          if ([...mine.keys()].some(id => live.includes(id) && ancestors(id).includes(noteId(h.id)))) reached.clearedOverMine++
          else if (live.some(id => rows.get(id)!.content.includes(noteId(h.id)))) reached.clearedLinked++
        }
        if (moved) reached.resyncAfterMove++
        await library.sync(op.book)
        const synced = await library.rows()
        for (const h of op.book.highlights) {
          if (!removedByUser.has(highlightId(h.id))) {
            expect(synced.find(row => row.id === highlightId(h.id)), `highlight ${h.id}`).toMatchObject({deleted: 0})
          }
        }
        lastExport = op.book
      } else if (op.op === 'write') {
        const under = pick(op.under)
        if (!under) continue
        const target = op.linksTo === null ? undefined : pick(op.linksTo)
        const text = `mine ${mine.size}.`
        mine.set(await library.write(under, target ? `${text} ((${target}))` : text), text)
      } else if (op.op === 'edit') {
        const id = pick(op.id)
        if (id && !mine.has(id)) await library.edit(id, isDocument(id) ? RENAMED : 'edited, see [[Deep Work]]')
      } else if (op.op === 'move') {
        const id = pick(op.id)
        const under = pick(op.under)
        if (!id || !under || id === under || ancestors(under).includes(id)) continue
        await library.repo.mutate.move({id, parentId: under, position: {kind: 'last'}})
        moved = true
      } else {
        const id = pick(op.id)
        if (!id) continue
        for (const below of rows.keys()) if (below === id || ancestors(below).includes(id)) removedByUser.add(below)
        await library.remove(id)
      }

      const after = new Map((await library.rows()).map(row => [row.id, row]))
      for (const [id, text] of mine) {
        if (removedByUser.has(id)) continue
        const row = after.get(id)!
        expect(row, JSON.stringify(op)).toMatchObject({deleted: 0, content: expect.stringContaining(text)})
        for (const [, target] of row.content.matchAll(/\(\(([\w-]+)\)\)/g)) {
          expect(after.get(target), `${row.content} after ${JSON.stringify(op)}`).toMatchObject({deleted: 0})
        }
      }
      expect(await library.liveBelowDeleted(), JSON.stringify(op)).toEqual([])
    }

    if (lastExport && !await restoresUnderDeletedParent(library, lastExport)) {
      // Twice before comparing: a sync can free a page name (an author page no
      // document points at any more), and the next one takes it back.
      await library.sync(lastExport)
      await library.sync(lastExport)
      const settled = await library.rows()
      await library.sync(lastExport)
      expect(await library.rows(), 'the same export again').toEqual(settled)
    }
  })), fuzzParams(6))
  if (isSmokeTier()) {
    expect(reached.clearedOverMine).toBeGreaterThan(0)
    expect(reached.clearedLinked).toBeGreaterThan(0)
    expect(reached.resyncAfterMove).toBeGreaterThan(0)
  }
}, fuzzTestTimeout())

// ---------------------------------------------------------------------------
// 2. the user's edits to what was imported

/** What a sync does to an imported highlight, note or title the user changed
 *  here since it was imported. The one place this suite states it:
 *  - 'the service text wins': the block says what was exported, an edit is
 *    replaced and a deleted highlight comes back;
 *  - 'local edits survive': the block stays as the user left it, deleted
 *    included, and only a text untouched here follows the service. */
type SyncRule = 'the service text wins' | 'local edits survive'
const SYNC_RULE = 'the service text wins' as SyncRule

/** A synced text by what was last imported and what its block should say now;
 *  null for no live block. */
interface SyncedText { imported: string | null; here: string | null }

const afterSync = (text: SyncedText, incoming: string | null): SyncedText => ({
  imported: incoming,
  here: SYNC_RULE === 'local edits survive' && text.here !== text.imported ? text.here : incoming,
})

const localEdits = fc.record({
  ...settings,
  ops: fc.array(fc.oneof(
    {weight: 2, arbitrary: fc.constant(FIRST_SYNC)},
    {weight: 2, arbitrary: exported(
      fc.constantFrom('Deep Work', 'Deep Work', 'Shallow'),
      fc.constantFrom('one', 'one', 'two'),
      fc.constantFrom(undefined, 'my note', 'my note', 'other'),
    ).map(book => ({op: 'sync' as const, book}))},
    {weight: 2, arbitrary: fc.record({op: fc.constant('edit' as const), id: fc.nat(30)})},
    {weight: 2, arbitrary: fc.record({op: fc.constant('remove' as const), id: fc.nat(30)})},
  ), {minLength: 3, maxLength: 6}).map(ops => [FIRST_SYNC, ...ops]),
})

it(`after a sync, ${SYNC_RULE}`, async () => {
  const reached = {resyncedEdit: 0, resyncedRemoval: 0}
  await fc.assert(fc.asyncProperty(localEdits, c => withLibrary(c, async library => {
    const texts = new Map<string, SyncedText>()
    const textOf = (id: string): SyncedText => texts.get(id) ?? {imported: null, here: null}
    let edits = 0

    for (const op of c.ops) {
      const live = [...texts].filter(([, text]) => text.here !== null).map(([id]) => id)
      if (op.op === 'sync') {
        const incoming = new Map<string, string | null>([[documentId(op.book.user_book_id), op.book.title!]])
        for (const h of op.book.highlights) {
          incoming.set(highlightId(h.id), h.text)
          incoming.set(noteId(h.id), h.note || null)
        }
        for (const [id, text] of incoming) {
          const was = textOf(id)
          if (was.imported !== null && was.here === null) reached.resyncedRemoval++
          else if (was.here !== was.imported) reached.resyncedEdit++
          texts.set(id, afterSync(was, text))
        }
        // A highlight that is not there has nowhere to put a note.
        for (const h of op.book.highlights) {
          if (texts.get(highlightId(h.id))!.here === null) texts.get(noteId(h.id))!.here = null
        }
        await library.sync(op.book)
      } else if (op.op === 'edit') {
        const id = live[op.id % live.length]
        const here = `edited here ${++edits}`
        texts.set(id, {...textOf(id), here})
        await library.edit(id, here)
      } else {
        const removable = live.filter(id => !isDocument(id))
        if (!removable.length) continue
        const id = removable[op.id % removable.length]
        const gone = [id, ...[...HIGHLIGHTS_OF.values()].flat().filter(h => highlightId(h) === id).map(noteId)]
        for (const each of gone) if (texts.has(each)) texts.set(each, {...textOf(each), here: null})
        await library.remove(id)
      }

      const rows = new Map((await library.rows()).map(row => [row.id, row]))
      const says = [...texts.keys()].map(id => [id, rows.get(id)?.deleted === 0 ? rows.get(id)!.content : null])
      expect(says, JSON.stringify(op)).toEqual([...texts].map(([id, text]) => [id, text.here]))
    }
  })), fuzzParams(6))
  if (isSmokeTier()) {
    expect(reached.resyncedEdit).toBeGreaterThan(0)
    expect(reached.resyncedRemoval).toBeGreaterThan(0)
  }
}, fuzzTestTimeout())

// ---------------------------------------------------------------------------
// 3. any payload

const oddText = fc.oneof(
  fc.constantFrom(
    'Cal', 'cal', ' Cal ', '2024-01-05', 'January 5th, 2024', '[[x]]', 'a]] b', '[[', '#t', 'x\ny', 'x\u2028y', '$&',
    '{title}', '((11111111-1111-4111-8111-111111111111))', 'today', 'é', 'e\u0301', 'a  b', '\u200b', 'constructor',
    '__proto__', 'Readwise Library', 'Highlights', 'Cal (Readwise)',
  ),
  fc.string({maxLength: 6}),
)
const absentable = (text: fc.Arbitrary<string>): fc.Arbitrary<string | null | undefined> =>
  fc.oneof({weight: 3, arbitrary: text}, {weight: 1, arbitrary: fc.constantFrom(null, undefined)})

const payloads = fc.record({
  ...settings,
  books: fc.array(fc.constantFrom(1, 1, 1, 2).chain(book => fc.record({
    user_book_id: fc.constant(book),
    title: absentable(oddText),
    author: absentable(oddText),
    document_note: absentable(oddText),
    highlights: fc.uniqueArray(
      fc.record({
        id: fc.constantFrom(...highlightsOf(book)),
        text: oddText,
        note: absentable(oddText),
        tags: fc.array(fc.record({name: oddText}), {maxLength: 2}),
      }),
      {selector: h => h.id, minLength: 1, maxLength: 2},
    ),
    titledAsAuthor: fc.boolean(),
  })).map(({titledAsAuthor, ...book}) => titledAsAuthor ? {...book, title: book.author} : book), {minLength: 2, maxLength: 4}),
})

it('lands any payload word for word', async () => {
  const reached = {retitledAsAuthor: 0, changedNote: 0}
  await fc.assert(fc.asyncProperty(payloads, c => withLibrary(c, async library => {
    for (const book of c.books) {
      const title = book.title?.trim()
      const before = await library.row(documentId(book.user_book_id))
      if (before && title && title === book.author?.trim() && title !== before.content) reached.retitledAsAuthor++
      for (const h of book.highlights) {
        const note = await library.row(noteId(h.id))
        if (note && h.text.trim() && h.note?.trim() && note.content !== h.note.trim()) reached.changedNote++
      }
      await library.sync(book)
      for (const h of book.highlights) {
        // The writer skips a highlight that is only whitespace.
        if (!h.text.trim()) continue
        expect(await library.row(highlightId(h.id))).toMatchObject({deleted: 0, content: h.text})
        if (h.note?.trim()) expect(await library.row(noteId(h.id))).toMatchObject({deleted: 0, content: h.note.trim()})
      }
      expect(await library.row(documentId(book.user_book_id))).toMatchObject({
        deleted: 0,
        content: title || expect.stringMatching(/^Readwise: /),
      })
    }
  })), fuzzParams(6))
  if (isSmokeTier()) {
    expect(reached.retitledAsAuthor).toBeGreaterThan(0)
    expect(reached.changedNote).toBeGreaterThan(0)
  }
}, fuzzTestTimeout())

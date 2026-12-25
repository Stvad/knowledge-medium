// @vitest-environment happy-dom
//
// Matrix ingest is the one consumer of attribute promotion that REMOVES the
// `key:: value` bullet it promoted, so a rewrite promotion makes on the way (a
// link stored as its URL, a stripped todo marker, a key with nothing after it)
// would leave the words stored nowhere.
//
// Property: every line of a message is still there after ingest, either as a
// block holding its text verbatim or as the property its key names, with every
// piece of the value in it. The oracle is the generator's own list of pieces,
// read against the message's rows; it never asks promotion what it did.
//
// Not generated: links to roamresearch.com pages, which ingest replaces with
// their label on purpose (`unwrapLinks`).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb.js'
import { createTestRepo } from '@/data/test/createTestRepo.js'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import type { AppExtension } from '@/facets/facet.js'
import { getOrCreatePropertiesPage } from '@/data/propertiesPage.js'
import { kernelPropertyUiExtension } from '@/components/propertyEditors/typesPropertyUi.js'
import { kernelValuePresetsExtension } from '@/components/propertyEditors/kernelValuePresets.js'
import { dailyNotesDataExtension } from '@/plugins/daily-notes/dataExtension.js'
import matrixContributions, { appendMatrixMessage, messageNodeId } from './matrix-chat-client.tsx'

const WS = 'ws-matrix'
const config = {
  workspaceId: WS,
  baseUrl: 'https://matrix.test',
  roomId: '!room:matrix.test',
  accessToken: 'fixture',
  autoStart: true,
}

const matrixDataExtensions = (matrixContributions as unknown as Array<{facet?: {id: string}}>)
  .filter(c => 'facet' in c && c.facet?.id !== 'core.app-mounts' && c.facet?.id !== 'core.app-effects')
  .map(c => c as unknown) as AppExtension[]

/** `W` stands for a word no other line has; `numbered` fills it in. */
const word = fc.constant('W')
const piece = fc.oneof(
  {weight: 7, arbitrary: word},
  {weight: 1, arbitrary: fc.constant('[W](https://e.com/W)')},
  {weight: 3, arbitrary: fc.constantFrom(
    '[[W]]', '#W', '((W))', '`W`', '"W"', '*', '{{[[TODO]]}}', '#DONE',
    '12', '013', '1e3', 'true', '2026-01-02', '[[2026-01-02]]', '[[[[interval]]:3.5]]', 'W:W',
  )},
)
const gap = fc.oneof(
  {weight: 5, arbitrary: fc.constantFrom(' ', '  ', ', ', '\t')},
  {weight: 1, arbitrary: fc.constantFrom('\r', '\u2028')},
)

interface Line {
  depth: number
  bullet: boolean
  /** The attribute's key; null for a line that is not `key:: value`. */
  key: string | null
  /** What the line says besides its key, each piece to be found again. */
  pieces: readonly string[]
  text: string
}

const attribute = fc.record({
  marker: fc.constantFrom('', '', '', '', '', '', '', '{{[[DONE]]}}', '#TODO'),
  key: fc.constantFrom('k', 'k', 'Count', 'Key Two', '[[page]]', 'types'),
  separator: fc.constantFrom(':: ', '::', ' ::  '),
  value: fc.oneof(
    {weight: 1, arbitrary: fc.constant([])},
    {weight: 7, arbitrary: fc.array(piece, {minLength: 1, maxLength: 2})},
  ),
  gap,
}).map(({marker, key, separator, value, gap}) => ({
  key,
  pieces: marker ? [marker, ...value] : value,
  text: `${marker ? `${marker} ` : ''}${key}${separator}${value.join(gap)}`,
}))
const prose = fc.record({value: fc.array(piece, {maxLength: 2}), gap}).map(({value, gap}) => {
  const pieces = ['W', ...value]
  return {key: null, pieces, text: pieces.join(gap)}
})
const said = fc.oneof({weight: 3, arbitrary: attribute}, {weight: 2, arbitrary: prose})
const placed = (place: fc.Arbitrary<Pick<Line, 'depth' | 'bullet'>>): fc.Arbitrary<Line> =>
  fc.tuple(place, said).map(([where, what]) => ({...where, ...what}))
/** An outline ingest can parse starts at a top-level bullet; anything else is
 *  kept as one block of text, so most messages start that way. */
const message = fc.tuple(
  placed(fc.oneof(
    {weight: 6, arbitrary: fc.constant({depth: 0, bullet: true})},
    {weight: 1, arbitrary: fc.record({depth: fc.constantFrom(0, 1), bullet: fc.boolean()})},
  )),
  fc.array(
    placed(fc.record({depth: fc.constantFrom(0, 0, 1, 1, 2), bullet: fc.constantFrom(true, true, true, true, false)})),
    {maxLength: 5},
  ),
).map(([first, rest]) => [first, ...rest])

const caseArb = fc.record({
  /** Definitions the workspace has before the first message: each decides
   *  whether a value can be promoted under its key at all. */
  definitions: fc.dictionary(
    fc.constantFrom('matrix:k', 'matrix:count'),
    fc.constantFrom('string', 'string-list', 'number', 'date', 'boolean', 'ref'),
    {maxKeys: 1},
  ),
  childBacked: fc.boolean(),
  /** Later messages meet the definitions the earlier ones minted. */
  messages: fc.array(message, {minLength: 1, maxLength: 3}),
  prng: fc.integer({min: 1, max: 2 ** 30}),
})

/** The same names in the text and in its pieces: both list the words in order. */
const numbered = (source: Line, wordsBefore: number): Line => {
  const filler = () => {
    let n = wordsBefore
    return (text: string) => text.replace(/W/g, () => `w${++n}w`)
  }
  return {...source, pieces: source.pieces.map(filler()), text: filler()(source.text)}
}

const written = ({depth, bullet, text}: Line): string => `${'  '.repeat(depth)}${bullet ? '- ' : ''}${text}`

interface StoredRow {content: string; properties: Record<string, unknown>}

const heldBy = (rows: readonly StoredRow[], {key, pieces, text, bullet}: Line): 'block' | 'property' | null => {
  const asWritten = new Set([text.trim(), ...(bullet ? [`- ${text}`.trim()] : [])])
  if (rows.some(row => row.content.split('\n').some(l => asWritten.has(l.trim())))) return 'block'
  if (key === null || pieces.length === 0) return null
  const name = `matrix:${key.toLowerCase()}`
  return rows.some(row => {
    const value = row.properties[name]
    const stored = (Array.isArray(value) ? value : [value]).map(String).join('\n')
    return value !== undefined && pieces.every(p => stored.includes(p))
  }) ? 'property' : null
}

describe('matrix ingest', () => {
  let shared: TestDb
  const guard = statefulFuzzGuard()
  beforeAll(async () => {
    shared = await createTestDb()
    // Every declined key warns, by design.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    await shared.cleanup()
  })

  it('keeps every line of a message, as a block or as the property it names', async () => {
    const reached = {promoted: 0, keptLink: 0, keptEmpty: 0, keptMarker: 0, separator: 0}
    await fc.assert(fc.asyncProperty(caseArb, c => guard.run(c.prng, async () => {
      const {db} = shared
      await resetTestDb(db)
      await db.execute(
        `INSERT INTO workspaces
           (id, name, owner_user_id, create_time, update_time, encryption_mode, properties_migration)
         VALUES (?, 'ws', 'user-1', 1, 1, 'none', ?)`,
        [WS, c.childBacked ? 'children' : null],
      )
      const {repo} = createTestRepo({
        db,
        user: {id: 'user-1'},
        extensions: [
          kernelPropertyUiExtension, kernelValuePresetsExtension, dailyNotesDataExtension, ...matrixDataExtensions,
        ],
      })
      try {
        repo.setActiveWorkspaceId(WS)
        await getOrCreatePropertiesPage(repo, WS)
        for (const [name, presetId] of Object.entries(c.definitions)) await repo.userSchemas.addSchema({name, presetId})

        let lineCount = 0
        for (const [index, drawn] of c.messages.entries()) {
          const lines = drawn.map(
            source => numbered(source, 10 * ++lineCount))
          const eventId = `$event-${index}`
          const body = lines.map(written).join('\n')
          await appendMatrixMessage(repo, config, {
            type: 'm.room.message',
            event_id: eventId,
            sender: '@someone:matrix.test',
            origin_server_ts: 1_700_000_000_000,
            content: {msgtype: 'm.text', body},
          }, () => {})

          const rows = (await db.getAll<{content: string; properties_json: string}>(
            `WITH RECURSIVE message(id) AS (
               SELECT id FROM blocks WHERE id = ? AND deleted = 0
               UNION ALL
               SELECT b.id FROM blocks b JOIN message ON b.parent_id = message.id WHERE b.deleted = 0
             )
             SELECT content, properties_json FROM blocks JOIN message USING (id)`,
            [messageNodeId(WS, eventId, [0])],
          )).map(row => ({
            content: row.content,
            properties: JSON.parse(row.properties_json) as Record<string, unknown>,
          }))

          const held = lines.map(l => heldBy(rows, l))
          const lost = lines.filter((_, i) => held[i] === null)
          expect(lost, JSON.stringify({body, rows})).toEqual([])

          for (const [i, l] of lines.entries()) {
            if (held[i] === 'property') reached.promoted++
            if (/[\r\u2028]/.test(l.text)) reached.separator++
            if (i === 0 || !l.bullet || l.key === null || held[i] !== 'block') continue
            if (l.pieces.length === 0) reached.keptEmpty++
            if (l.pieces.some(p => p.startsWith('[w'))) reached.keptLink++
            if (l.text.startsWith('{{[[DONE]]}}')) reached.keptMarker++
          }
        }
      } finally {
        await releaseTestRepos([repo])
      }
    })), fuzzParams(12))
    if (isSmokeTier()) {
      for (const [shape, count] of Object.entries(reached)) expect(count, shape).toBeGreaterThan(0)
    }
  }, fuzzTestTimeout())
})

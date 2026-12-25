/** Multiplies stored block rows into a larger graph, and stages rows the way
 *  a sync delivers them. */

import {normalizeReferences, type BlockReference} from '@/data/api'
import {BLOCKS_SYNCED_RAW_TABLE, BLOCK_STORAGE_COLUMNS} from '@/data/blockSchema.js'
import type {TestDb} from '@/data/test/createTestDb.js'

export type StoredRow = Record<string, unknown>

const COLUMNS = BLOCK_STORAGE_COLUMNS.map(column => column.name)
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

export const readRows = (db: TestDb['db']): Promise<StoredRow[]> =>
  db.getAll<StoredRow>(`SELECT ${COLUMNS.join(', ')} FROM blocks ORDER BY id`)

/** The `index`th id of `family` (below 65536). Scattered over the id space, as
 *  random ids are, but the same every time. */
export const scatteredId = (family: number, index: number): string =>
  `${(Math.imul(family * 100_003 + index + 1, 0x9e3779b1) >>> 0).toString(16).padStart(8, '0')}-${family.toString(16).padStart(4, '0')}-4000-8000-${index.toString(16).padStart(12, '0')}`

/** Stored in the order of their ids, which a copy changes. */
const inStoredOrder = (references: string): string =>
  JSON.stringify(normalizeReferences(JSON.parse(references) as BlockReference[]))

/** `copies` of `rows` under fresh ids, the first of them copy number `first`:
 *  a number names the same ids every time. References among the rows follow
 *  their copy; references to anything else are kept. `rename` runs on every
 *  text cell, to give each copy its own page names. */
export const cloneRows = (
  rows: readonly StoredRow[], copies: number, rename: (text: string, copy: number) => string, first = 0,
) => {
  const index = new Map(rows.map((row, n) => [String(row.id), n]))
  const idIn = (copy: number, id: string): string => {
    const n = index.get(id)
    return n === undefined ? id : scatteredId(copy, n)
  }
  const out: StoredRow[] = []
  for (let copy = first; copy < first + copies; copy++) {
    for (const row of rows) {
      const cloned: StoredRow = Object.fromEntries(Object.entries(row).map(([key, value]) => [
        key,
        typeof value === 'string' && (key === 'id' || key === 'parent_id' || key === 'content' || key.endsWith('_json'))
          ? rename(value.replace(UUID, id => idIn(copy, id)), copy) : value,
      ]))
      out.push({...cloned, references_json: inStoredOrder(String(cloned.references_json))})
    }
  }
  return {rows: out, idIn}
}

export const stageRows = async (db: TestDb['db'], rows: readonly StoredRow[]): Promise<void> => {
  for (let i = 0; i < rows.length; i += 5000) {
    await db.writeTransaction(async tx => {
      for (const row of rows.slice(i, i + 5000)) {
        await tx.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql, COLUMNS.map(name => row[name] ?? null))
      }
    })
  }
}

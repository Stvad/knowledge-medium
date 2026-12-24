// @vitest-environment node
/**
 * Fuzz suite for `raiseProtocol.ts`: what `repo.tx` recovers from the message
 * of an error a storage trigger raised.
 *
 * The recovered alias and block ids name the page the collision dialog offers
 * to merge into and the parent a `ParentDeletedError` reports, so they must be
 * exactly the values the rejected write carried. The messages are therefore
 * raised by the PRODUCTION triggers in a real SQLite, not by an encoder written
 * here; the oracle is the values the generator wrote.
 *
 * A driver may put its own text around the message. Fields have no terminator of
 * their own, so what may follow the last one is limited: after an alias message,
 * text holding no whole hex pair at its start; after a parent-deleted id, only a
 * further separated field.
 *
 * Aliases are well-formed Unicode: SQLite stores UTF-8, so a lone surrogate is
 * already replaced before any trigger sees it.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import { codePointUnitArb } from '@/test/arbitraries/utf16'
import { CREATE_BLOCKS_TABLE_SQL } from '@/data/blockSchema'
import {
  CREATE_BLOCK_ALIASES_TABLE_SQL,
  CREATE_BLOCK_ALIASES_WORKSPACE_UNIQUE_TRIGGER_SQL,
  CREATE_BLOCKS_PARENT_NOT_DELETED_INSERT_TRIGGER_SQL,
  CREATE_BLOCKS_PARENT_NOT_DELETED_UPDATE_TRIGGER_SQL,
  CREATE_TX_CONTEXT_TABLE_SQL,
  SEED_TX_CONTEXT_ROW_SQL,
} from './clientSchema'
import { parseAliasCollisionError, parseParentDeletedError } from './raiseProtocol'

// ──── raising through the real triggers ────

let db: DatabaseSync
beforeAll(() => {
  db = new DatabaseSync(':memory:')
  for (const sql of [
    CREATE_TX_CONTEXT_TABLE_SQL,
    SEED_TX_CONTEXT_ROW_SQL,
    CREATE_BLOCKS_TABLE_SQL,
    CREATE_BLOCK_ALIASES_TABLE_SQL,
    CREATE_BLOCK_ALIASES_WORKSPACE_UNIQUE_TRIGGER_SQL,
    CREATE_BLOCKS_PARENT_NOT_DELETED_INSERT_TRIGGER_SQL,
    CREATE_BLOCKS_PARENT_NOT_DELETED_UPDATE_TRIGGER_SQL,
  ]) db.exec(sql)
  // The triggers check local writes only.
  db.exec(`UPDATE tx_context SET source = 'user' WHERE id = 1`)
})
afterAll(() => { db.close() })

/** The message of the error `write` fails with; nothing it wrote stays. */
const messageRaisedBy = (write: () => void): string => {
  db.exec('BEGIN')
  try {
    write()
  } catch (err) {
    return (err as Error).message
  } finally {
    db.exec('ROLLBACK')
  }
  throw new Error('expected a trigger to reject the write')
}

const aliasCollision = (workspaceId: string, alias: string, blockId: string): string =>
  messageRaisedBy(() => {
    const claim = db.prepare('INSERT INTO block_aliases (block_id, workspace_id, alias, alias_lower) VALUES (?, ?, ?, ?)')
    claim.run(`${blockId}-claimant`, workspaceId, alias, '')
    claim.run(blockId, workspaceId, alias, '')
  })

const parentDeleted = (parentId: string, via: 'insert' | 'update'): string =>
  messageRaisedBy(() => {
    const insert = db.prepare(`
      INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
        created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
      VALUES (?, 'ws', ?, 'a0', '', '{}', '[]', 0, 0, 0, 'u', 'u', ?)`)
    insert.run(parentId, null, 1)
    if (via === 'insert') {
      insert.run('child', parentId, 0)
    } else {
      insert.run('child', null, 0)
      db.prepare(`UPDATE blocks SET parent_id = ? WHERE id = 'child'`).run(parentId)
    }
  })

// ──── generators ────

const idArb = fc.oneof(
  fc.uuid(),
  // Deterministic ids: hex with `:` and `-`.
  fc.string({unit: fc.constantFrom(...'0123456789abcdef:-'), minLength: 1, maxLength: 24}),
)

/** Alias text with what the wire format itself uses: the separator, the
 *  prefixes, and hex digits, and bytes a text decoder treats specially. */
const aliasArb = fc.oneof(
  fc.string({unit: codePointUnitArb, minLength: 1, maxLength: 12}),
  fc.string({
    unit: fc.constantFrom('\x1f', '\ufeff', '\0', 'alias_collision', 'parent_deleted', 'A', 'f', '0', ' ', 'é', '\u{1f600}'),
    minLength: 1,
    maxLength: 8,
  }),
)

const driverPrefixArb = fc.constantFrom('', 'SQLITE_CONSTRAINT_TRIGGER: ', 'Error code 1811: ', 'abc ')
const driverSuffixArb = fc.constantFrom('', ' (code 1811)', ': constraint failed', '"', '\nabcdef', 'a wrapper')

// ──── properties ────

describe('raise protocol (fuzz)', () => {
  it('recovers exactly what a colliding alias write carried', () => {
    fc.assert(fc.property(
      idArb, aliasArb, idArb, driverPrefixArb, driverSuffixArb,
      (workspaceId, alias, blockId, prefix, suffix) => {
        const err = new Error(prefix + aliasCollision(workspaceId, alias, blockId) + suffix)
        expect(parseAliasCollisionError(err)).toEqual({workspaceId, alias, attemptedBlockId: blockId})
        // `repo.tx` asks both parsers; only one may claim an error.
        expect(parseParentDeletedError(err)).toBeNull()
      },
    ), fuzzParams(500))
  }, fuzzTestTimeout())

  it('recovers the id of the deleted parent', () => {
    fc.assert(fc.property(
      idArb.filter(id => id !== 'child'), fc.constantFrom<'insert' | 'update'>('insert', 'update'), driverPrefixArb,
      fc.constantFrom('', '\x1f', '\x1flater field'),
      (parentId, via, prefix, laterField) => {
        const err = new Error(prefix + parentDeleted(parentId, via) + laterField)
        expect(parseParentDeletedError(err)).toEqual({parentId})
        expect(parseAliasCollisionError(err)).toBeNull()
      },
    ), fuzzParams(300))
  }, fuzzTestTimeout())

  it('claims no other error, and never throws over the one being handled', () => {
    const fragmentArb = fc.constantFrom('alias_collision', 'parent_deleted', '\x1f', 'A', '4G', 'zz', 'FF', ' ', ':')
    fc.assert(fc.property(
      fc.oneof(
        fc.anything(),
        fc.record({message: fc.anything()}),
        fc.string({unit: fragmentArb, maxLength: 9}).map(message => new Error(message)),
      ),
      err => {
        const message = err !== null && typeof err === 'object' ? (err as {message?: unknown}).message : undefined
        const [collision, parent] = [parseAliasCollisionError(err), parseParentDeletedError(err)]
        if (typeof message !== 'string' || !message.includes('alias_collision\x1f')) expect(collision).toBeNull()
        if (typeof message !== 'string' || !message.includes('parent_deleted\x1f')) expect(parent).toBeNull()
        // An empty id would be reported as a real parent.
        if (parent !== null) expect(parent.parentId).not.toBe('')
      },
    ), fuzzParams(1000))
  }, fuzzTestTimeout())
})

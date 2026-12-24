import type { TestDb } from '@/data/test/createTestDb'

/** SQL methods of the context a write transaction hands its body. */
const STATEMENT_METHODS = new Set(['execute', 'getAll', 'getOptional', 'get'])

/** Run `body` and return the SQL every write transaction in it sent, in order.
 *  Transactions only: reads on the database's own handle are not recorded. */
export const recordTxStatements = async (
  db: TestDb['db'],
  body: () => Promise<unknown>,
): Promise<string[]> => {
  const statements: string[] = []
  const real = db.writeTransaction.bind(db)
  db.writeTransaction = ((fn: (tx: object) => Promise<unknown>, ...rest: never[]) =>
    real(tx => fn(new Proxy(tx, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target) as unknown
        if (typeof value !== 'function') return value
        if (typeof key !== 'string' || !STATEMENT_METHODS.has(key)) return value.bind(target)
        return (sql: string, ...args: unknown[]) => {
          statements.push(sql)
          return value.call(target, sql, ...args)
        }
      },
    })), ...rest)) as typeof db.writeTransaction
  try {
    await body()
  } finally {
    // A prototype method, so deleting the own copy restores it.
    delete (db as Partial<typeof db>).writeTransaction
  }
  return statements
}

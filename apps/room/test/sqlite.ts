import { Sql, StoreError } from '@monogatari/store/Sql'
import { Effect } from 'effect'
import { DatabaseSync } from 'node:sqlite'

const storeError = (cause: unknown): StoreError =>
  new StoreError({ message: cause instanceof Error ? cause.message : String(cause) })

/** The store's `Sql` over an in-memory `node:sqlite` database, for tests. */
export const memorySql = (): Sql['Service'] => {
  const db = new DatabaseSync(':memory:')
  return Sql.of({
    all: Effect.fn('MemorySql.all')(function* (sql, params) {
      return yield* Effect.try({ try: () => db.prepare(sql).all(...params), catch: storeError })
    }),
    run: Effect.fn('MemorySql.run')(function* (sql, params) {
      const result = yield* Effect.try({
        try: () => db.prepare(sql).run(...params),
        catch: storeError,
      })
      return { changes: Number(result.changes), lastRowId: Number(result.lastInsertRowid) }
    }),
    batch: Effect.fn('MemorySql.batch')(function* (statements) {
      yield* Effect.try({
        try: () => {
          db.exec('BEGIN')
          for (const s of statements) db.prepare(s.sql).run(...s.params)
          db.exec('COMMIT')
        },
        catch: (cause) => {
          if (db.isTransaction) db.exec('ROLLBACK')
          return storeError(cause)
        },
      })
    }),
  })
}

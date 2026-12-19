import { Sql, type SqlStatement, StoreError } from '@monogatari/store/Sql'
import { Effect } from 'effect'

/**
 * The store's `Sql` service over the two databases the Table reaches: D1, for
 * the settings and profiles the API Worker shares, and the Durable Object's own
 * SQLite, for the grammar question pools.
 */

const storeError = (cause: unknown): StoreError =>
  new StoreError({ message: cause instanceof Error ? cause.message : String(cause) })

const prepareAll = (db: D1Database, statements: ReadonlyArray<SqlStatement>) =>
  statements.map((s) => db.prepare(s.sql).bind(...s.params))

const execAll = (storage: DurableObjectStorage, statements: ReadonlyArray<SqlStatement>) => {
  for (const s of statements) storage.sql.exec(s.sql, ...s.params).toArray()
}

const transact = (storage: DurableObjectStorage, statements: ReadonlyArray<SqlStatement>) =>
  storage.transactionSync(() => execAll(storage, statements))

/** `Sql` over a D1 binding. */
export const d1Sql = (db: D1Database): Sql['Service'] =>
  Sql.of({
    all: Effect.fn('RoomSql.d1.all')(function* (sql, params) {
      const result = yield* Effect.tryPromise({
        try: () =>
          db
            .prepare(sql)
            .bind(...params)
            .all(),
        catch: storeError,
      })
      return result.results
    }),
    run: Effect.fn('RoomSql.d1.run')(function* (sql, params) {
      const result = yield* Effect.tryPromise({
        try: () =>
          db
            .prepare(sql)
            .bind(...params)
            .run(),
        catch: storeError,
      })
      return { changes: result.meta.changes, lastRowId: result.meta.last_row_id }
    }),
    batch: Effect.fn('RoomSql.d1.batch')(function* (statements) {
      if (statements.length === 0) return
      yield* Effect.tryPromise({
        try: () => db.batch(prepareAll(db, statements)),
        catch: storeError,
      })
    }),
  })

/** `Sql` over a Durable Object's SQLite storage. Its calls are synchronous. */
export const durableSql = (storage: DurableObjectStorage): Sql['Service'] =>
  Sql.of({
    all: Effect.fn('RoomSql.durable.all')(function* (sql, params) {
      return yield* Effect.try({
        try: () => storage.sql.exec(sql, ...params).toArray(),
        catch: storeError,
      })
    }),
    run: Effect.fn('RoomSql.durable.run')(function* (sql, params) {
      return yield* Effect.try({
        try: () => {
          const cursor = storage.sql.exec(sql, ...params)
          cursor.toArray()
          const id = storage.sql.exec('SELECT last_insert_rowid() AS id').one()['id']
          return { changes: cursor.rowsWritten, lastRowId: typeof id === 'number' ? id : 0 }
        },
        catch: storeError,
      })
    }),
    batch: Effect.fn('RoomSql.durable.batch')(function* (statements) {
      yield* Effect.try({
        try: () => transact(storage, statements),
        catch: storeError,
      })
    }),
  })

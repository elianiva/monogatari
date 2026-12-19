import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Sql, StoreError, type SqlValue } from './Sql.ts'

/** The part of `node:sqlite`'s `DatabaseSync` the adapter uses. */
export type SqliteDatabase = Readonly<{
  prepare: (sql: string) => Readonly<{
    all: (...params: ReadonlyArray<SqlValue>) => ReadonlyArray<unknown>
    run: (
      ...params: ReadonlyArray<SqlValue>
    ) => Readonly<{ changes: number | bigint; lastInsertRowid: number | bigint }>
  }>
  exec: (sql: string) => void
}>

/**
 * `Sql` over a synchronous `node:sqlite` database. Tests provide it; the
 * Workers implement `Sql` over their D1 binding instead.
 */
export const sqliteLayer = (db: SqliteDatabase): Layer.Layer<Sql> =>
  Layer.succeed(Sql, {
    all: Effect.fn('Sql.all')((sql: string, params: ReadonlyArray<SqlValue>) =>
      Effect.try({
        try: () => db.prepare(sql).all(...params),
        catch: (cause) =>
          new StoreError({ message: cause instanceof Error ? cause.message : String(cause) }),
      }),
    ),
    run: Effect.fn('Sql.run')((sql: string, params: ReadonlyArray<SqlValue>) =>
      Effect.try({
        try: () => {
          const result = db.prepare(sql).run(...params)
          return { changes: Number(result.changes), lastRowId: Number(result.lastInsertRowid) }
        },
        catch: (cause) =>
          new StoreError({ message: cause instanceof Error ? cause.message : String(cause) }),
      }),
    ),
    batch: Effect.fn('Sql.batch')(
      (statements: ReadonlyArray<Readonly<{ sql: string; params: ReadonlyArray<SqlValue> }>>) =>
        Effect.try({
          try: () => {
            db.exec('BEGIN')
            try {
              for (const statement of statements) db.prepare(statement.sql).run(...statement.params)
              db.exec('COMMIT')
            } catch (cause) {
              db.exec('ROLLBACK')
              throw cause
            }
          },
          catch: (cause) =>
            new StoreError({ message: cause instanceof Error ? cause.message : String(cause) }),
        }),
    ),
  })

/** Runs migration SQL files against a `node:sqlite` database, in order. */
export const migrate = (db: SqliteDatabase, migrations: ReadonlyArray<string>): void => {
  for (const sql of migrations) db.exec(sql)
}

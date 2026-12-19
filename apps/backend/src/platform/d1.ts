import * as Effect from 'effect/Effect'
import { Sql, StoreError, type SqlStatement, type SqlValue } from '@monogatari/store/Sql'

/** The part of a Cloudflare D1 binding the store uses. */
export interface D1Statement {
  bind(...values: unknown[]): D1Statement
  all(): Promise<{ results: Array<unknown> }>
  run(): Promise<{ meta: { changes?: number; last_row_id?: number } }>
}

export interface D1Like {
  prepare(query: string): D1Statement
  batch(statements: D1Statement[]): Promise<unknown>
}

const failure = (cause: unknown): StoreError =>
  new StoreError({ message: cause instanceof Error ? cause.message : String(cause) })

/**
 * The `Sql` service over a D1 binding. Each statement is a fresh prepared
 * statement; a batch runs in one D1 transaction.
 */
export const d1Sql = (db: D1Like): Sql['Service'] => {
  const service: Sql['Service'] = {
    all: Effect.fn('D1.all')((sql: string, params: ReadonlyArray<SqlValue>) =>
      Effect.tryPromise({
        try: () =>
          db
            .prepare(sql)
            .bind(...params)
            .all(),
        catch: failure,
      }).pipe(Effect.map((result) => result.results)),
    ),
    run: Effect.fn('D1.run')((sql: string, params: ReadonlyArray<SqlValue>) =>
      Effect.tryPromise({
        try: () =>
          db
            .prepare(sql)
            .bind(...params)
            .run(),
        catch: failure,
      }).pipe(
        Effect.map((result) => ({
          changes: Number(result.meta.changes ?? 0),
          lastRowId: Number(result.meta.last_row_id ?? 0),
        })),
      ),
    ),
    batch: Effect.fn('D1.batch')((statements: ReadonlyArray<SqlStatement>) =>
      Effect.tryPromise({
        try: () =>
          db.batch(
            statements.map((statement) => db.prepare(statement.sql).bind(...statement.params)),
          ),
        catch: failure,
      }).pipe(Effect.asVoid),
    ),
  }
  return service
}

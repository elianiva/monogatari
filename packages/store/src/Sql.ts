import { Context, type Effect, Schema } from 'effect'

/** A value D1 binds to a `?` placeholder. */
export type SqlValue = string | number | null

export type SqlStatement = Readonly<{ sql: string; params: ReadonlyArray<SqlValue> }>

/** D1 did not answer, or refused a statement. */
export class StoreError extends Schema.TaggedError<StoreError, { readonly brand: unique symbol }>()(
  'StoreError',
  {
    message: Schema.String,
  },
) {}

/**
 * The part of D1 the store queries use. The API Worker implements it over its
 * `DB` binding, the Room Worker over its Alchemy D1 client, and tests over
 * `node:sqlite`. Rows come back as plain objects keyed by column name.
 */
export class Sql extends Context.Service<
  Sql,
  {
    readonly all: (
      sql: string,
      params: ReadonlyArray<SqlValue>,
    ) => Effect.Effect<ReadonlyArray<unknown>, StoreError>
    readonly run: (
      sql: string,
      params: ReadonlyArray<SqlValue>,
    ) => Effect.Effect<Readonly<{ changes: number; lastRowId: number }>, StoreError>
    /** Runs the statements in one transaction. */
    readonly batch: (statements: ReadonlyArray<SqlStatement>) => Effect.Effect<void, StoreError>
  }
>()('monogatari/store/Sql') {}

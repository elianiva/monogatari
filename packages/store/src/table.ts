import { Effect, Schema } from 'effect'
import { Sql, StoreError } from './Sql.ts'

/**
 * The queries the Room table runs: the admin's settings for each job, and the
 * profile writes a game asks for. Each one is a query the Go server ran.
 */

const SettingRow = Schema.Struct({ key: Schema.String, value: Schema.String })

/** The note a reading lookup leaves on a student's profile, as Go's `saveLookups` writes it. */
const REVIEW_OUTCOME = 'review'

/** Every row of `settings`, by key. A key the admin never saved is absent. */
export const readSettings: Effect.Effect<Record<string, string>, StoreError, Sql> = Effect.gen(
  function* () {
    const sql = yield* Sql
    const rows = yield* sql.all('SELECT key, value FROM settings', [])
    const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(SettingRow))(rows).pipe(
      Effect.mapError((error) => new StoreError({ message: error.message })),
    )
    const out: Record<string, string> = {}
    for (const row of decoded) out[row.key] = row.value
    return out
  },
).pipe(Effect.withSpan('TableStore.readSettings'))

/** Saves the level a student picked in the lobby to their profile. */
export const saveLevel = Effect.fn('TableStore.saveLevel')(function* (
  userId: number,
  level: string,
) {
  const sql = yield* Sql
  yield* sql.run('UPDATE users SET level = ? WHERE id = ?', [level, userId])
})

/**
 * Keeps the words a student looked up while reading as notes to review, one
 * note per word, in one transaction.
 */
export const saveLookups = Effect.fn('TableStore.saveLookups')(function* (
  userId: number,
  words: ReadonlyArray<Readonly<{ jp: string; en: string }>>,
) {
  if (words.length === 0) return
  const sql = yield* Sql
  yield* sql.batch(
    words.map((w) => ({
      sql: 'INSERT INTO notes(user_id, target, outcome, note) VALUES(?, ?, ?, ?)',
      params: [
        userId,
        w.jp,
        REVIEW_OUTCOME,
        w.en === '' ? 'Looked up while reading' : `Looked up while reading: ${w.en}`,
      ],
    })),
  )
})

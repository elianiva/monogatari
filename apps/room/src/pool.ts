import { GenerateError, isOnline, type Writer, type WriterSettings } from '@monogatari/ai'
import { Exercise } from '@monogatari/rpc/content'
import type { JobOf } from '@monogatari/rpc/table'
import type { Sql, StoreError } from '@monogatari/store/Sql'
import { Effect, Random, Result, Schema } from 'effect'

/**
 * The grammar question pools, ported from Go's `exStore`, `questionsFor`,
 * `topUp`, and `fillPool`. A pool holds the checked questions of one grammar
 * point at one level and kind, so a point is written once and every later game
 * reuses it. The pools live in the Table's SQLite.
 */

/** How many questions a pool is topped up to, per kind. */
export const POOL_TARGET = { choice: 16, write: 8 } as const

type ExercisesJob = JobOf<'grammar.exercises'>

export interface QuestionPool {
  /**
   * Answers a `grammar.exercises` job: `count` questions from the pool in
   * random order, written first when the pool is too small. A thin pool
   * repeats questions rather than failing the game. Offline, the writer's mock
   * questions are returned and the pool is not touched.
   */
  readonly take: (
    settings: WriterSettings,
    job: ExercisesJob,
  ) => Effect.Effect<ReadonlyArray<Exercise>, GenerateError | StoreError>
  /** Fills the job's pool toward its target. One run per pool at a time; failures are logged. */
  readonly topUp: (settings: WriterSettings, job: ExercisesJob) => Effect.Effect<void>
  /** The questions a pool holds, in the order they were stored. */
  readonly list: (pool: string) => Effect.Effect<ReadonlyArray<Exercise>, StoreError>
}

/** The pool a job draws from: `<pointId>@<level>/<kind>`. */
export const poolKey = (job: ExercisesJob): string => `${job.pool}/${job.kind}`

const Stored = Schema.Struct({ body: Schema.String })
const ExerciseJson = Schema.fromJsonString(Exercise)

export const makePool = Effect.fn('QuestionPool.make')(function* (
  sql: Sql['Service'],
  writer: Writer['Service'],
) {
  yield* sql.run(
    `CREATE TABLE IF NOT EXISTS questions (
      pool TEXT NOT NULL,
      id TEXT NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (pool, id)
    )`,
    [],
  )
  /** Pools a background top-up is filling, so only one runs per pool. */
  const filling = new Set<string>()

  const list = Effect.fn('QuestionPool.list')(function* (pool: string) {
    const rows = yield* sql.all('SELECT body FROM questions WHERE pool = ? ORDER BY rowid', [pool])
    const out: Array<Exercise> = []
    for (const row of rows) {
      const stored = Schema.decodeUnknownResult(Stored)(row)
      if (Result.isFailure(stored)) continue
      const exercise = Schema.decodeResult(ExerciseJson)(stored.success.body)
      if (Result.isSuccess(exercise)) out.push(exercise.success)
    }
    return out
  })

  /** Stores new questions and skips any whose id the pool already has. */
  const add = Effect.fn('QuestionPool.add')(function* (
    pool: string,
    exercises: ReadonlyArray<Exercise>,
  ) {
    const statements = []
    for (const e of exercises) {
      const body = yield* Schema.encodeEffect(ExerciseJson)(e).pipe(Effect.orDie)
      statements.push({
        sql: 'INSERT OR IGNORE INTO questions(pool, id, body) VALUES(?, ?, ?)',
        params: [pool, e.id, body],
      })
    }
    if (statements.length > 0) yield* sql.batch(statements)
  })

  /** Asks the writer for questions, keeps the ones of the job's kind, and stores them. */
  const fill = Effect.fn('QuestionPool.fill')(function* (
    settings: WriterSettings,
    job: ExercisesJob,
    need: number,
  ) {
    const tag = job.kind === 'write' ? 'Write' : 'Choice'
    const written = yield* writer.exercises(settings, job.point, job.level, job.kind, need)
    const keep = written.filter((e) => e._tag === tag)
    yield* add(poolKey(job), keep)
    yield* Effect.logInfo(
      `grammar ${job.point.pattern}: stored ${keep.length}/${written.length} ${job.kind} questions`,
    )
    if (keep.length === 0) {
      return yield* new GenerateError({ message: 'every question was rejected by the reviewer' })
    }
  })

  const take = Effect.fn('QuestionPool.take')(function* (
    settings: WriterSettings,
    job: ExercisesJob,
  ) {
    if (!isOnline(settings)) {
      return yield* writer.exercises(settings, job.point, job.level, job.kind, job.count)
    }
    const key = poolKey(job)
    let have = yield* list(key)
    if (have.length < job.count) {
      const filled = yield* Effect.result(fill(settings, job, job.count - have.length))
      if (Result.isFailure(filled)) {
        if (have.length === 0) return yield* filled.failure
        yield* Effect.logWarning(`grammar ${key}: ${filled.failure.message}`)
      }
      have = yield* list(key)
    }
    if (have.length === 0) {
      return yield* new GenerateError({ message: 'no questions could be written' })
    }
    const out = yield* Random.shuffle(have)
    const n = out.length
    while (out.length < job.count) out.push(...out.slice(0, Math.min(job.count - out.length, n)))
    return out.slice(0, job.count)
  })

  const topUp = Effect.fn('QuestionPool.topUp')(function* (
    settings: WriterSettings,
    job: ExercisesJob,
  ) {
    if (!isOnline(settings)) return
    const key = poolKey(job)
    if (filling.has(key)) return
    filling.add(key)
    yield* Effect.gen(function* () {
      const have = yield* list(key)
      const need = POOL_TARGET[job.kind] - have.length
      if (need > 0) yield* fill(settings, job, need).pipe(Effect.timeout('5 minutes'))
    }).pipe(
      Effect.catch((error) => Effect.logWarning(`top up ${key}: ${error.message}`)),
      Effect.ensuring(Effect.sync(() => filling.delete(key))),
    )
  })

  return { take, topUp, list } satisfies QuestionPool
})

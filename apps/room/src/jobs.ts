import {
  type Gemini,
  judgePronunciation,
  levelDesc,
  type PlayerInfo,
  type ScriptEntry,
  type Writer,
} from '@monogatari/ai'
import type { Exercise } from '@monogatari/rpc/content'
import type { Job, JobTag, Reason, TableEvent } from '@monogatari/rpc/table'
import { Sql, type StoreError } from '@monogatari/store/Sql'
import { readSettings, saveLevel, saveLookups } from '@monogatari/store/table'
import type { TableState } from '@monogatari/table/table'
import { Cause, Effect, Result, Schema, Stream } from 'effect'
import type { QuestionPool } from './pool.ts'
import { type RoomSettings, roomSettings } from './settings.ts'

/**
 * Runs the work the table asks for. Each job is answered with `JobDone` or
 * `JobFailed` through `feed`, the Table's serialized step, so a result never
 * interleaves with another event.
 */

export type JobDeps = Readonly<{
  writer: Writer['Service']
  gemini: Gemini['Service']
  pool: QuestionPool
  /** D1: the admin's settings and the student profiles. */
  d1: Sql['Service']
  /** The table's state now, to see whether a game is still the one a job started for. */
  current: Effect.Effect<TableState>
}>

type Feed<R> = (event: TableEvent) => Effect.Effect<void, never, R>
type Started = Readonly<{ id: string; job: Job }>

/** The reason a failed job reports, by the error it failed with. */
const reasonOf = (tag: string): Reason => {
  switch (tag) {
    case 'GenerateError':
      return 'model'
    case 'StoreError':
      return 'store'
    case 'TimeoutError':
      return 'timeout'
    case 'SchemaError':
      return 'invalid'
    default:
      return 'unknown'
  }
}

const failedFrom = <E extends Readonly<{ _tag: string; message: string }>>(
  id: string,
  cause: Cause.Cause<E>,
): TableEvent => {
  const error = Cause.findError(cause)
  return Result.isSuccess(error)
    ? {
        _tag: 'JobFailed',
        id,
        reason: reasonOf(error.success._tag),
        message: error.success.message,
      }
    : { _tag: 'JobFailed', id, reason: 'unknown', message: Cause.pretty(cause) }
}

/** The players a plan or script is written for, as the Go room built them. */
const playersOf = (
  players: ReadonlyArray<
    Readonly<{ index: number; name: string; level: string; pos: PlayerInfo['pos'] }>
  >,
): Array<PlayerInfo> =>
  players.map((p) => ({
    index: p.index,
    name: p.name,
    level: p.level,
    pos: p.pos,
    levelDesc: levelDesc[p.level] ?? '',
  }))

/** The seated players with their seat index, as the table numbers them in a plan. */
const seatsOf = (state: TableState) =>
  state.story.players.map((p, index) => ({ index, name: p.name, level: p.level, pos: p.pos }))

/** The job id of each turn's line, from the turns the table started them for. */
const turnsOf = (started: ReadonlyArray<Started>, state: TableState): Map<number, string> => {
  const byTurn = new Map<number, string>()
  for (const p of state.pending) {
    if (p.turn >= 0 && started.some((s) => s.id === p.id)) byTurn.set(p.turn, p.id)
  }
  return byTurn
}

/** Fails every job in `open`. */
const failAll = <R>(feed: Feed<R>, open: ReadonlySet<string>, reason: Reason, message: string) =>
  Effect.forEach([...open], (id) => feed({ _tag: 'JobFailed', id, reason, message }), {
    discard: true,
  })

/** Answers the line job of each streamed line, once, and takes it out of `open`. */
const lineAnswerer =
  <R>(feed: Feed<R>, byTurn: ReadonlyMap<number, string>, open: Set<string>) =>
  (entry: ScriptEntry): Effect.Effect<void, never, R> => {
    const id = byTurn.get(entry.index)
    if (id === undefined || !open.has(id)) return Effect.void
    open.delete(id)
    return feed({ _tag: 'JobDone', id, tag: 'story.line', result: entry.line })
  }

/** Passes questions through, and marks `found` when there are any. */
const noteFound =
  (found: { value: boolean }) =>
  (questions: ReadonlyArray<Exercise>): ReadonlyArray<Exercise> => {
    if (questions.length > 0) found.value = true
    return questions
  }

/** The players' levels, once each, in Go's sorted order. */
const levelsOf = (state: TableState) => {
  const levels = new Set(state.story.players.map((p) => p.level))
  return [...levels].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export const makeJobRunner = (deps: JobDeps) => {
  const settings: Effect.Effect<RoomSettings, StoreError> = readSettings.pipe(
    Effect.map(roomSettings),
    Effect.provideService(Sql, deps.d1),
  )

  /** Runs `work` and feeds its result, or its failure, back as the job's answer. */
  const answer = <A, E extends Readonly<{ _tag: string; message: string }>, R>(
    feed: Feed<R>,
    id: string,
    tag: JobTag,
    work: Effect.Effect<A, E>,
  ): Effect.Effect<void, never, R> =>
    work.pipe(
      Effect.matchCauseEffect({
        onSuccess: (result) => feed({ _tag: 'JobDone', id, tag, result }),
        onFailure: (cause) => feed(failedFrom(id, cause)),
      }),
    )

  /** One job other than a story line. */
  const single = <R>(feed: Feed<R>, started: Started): Effect.Effect<void, never, R> => {
    const { id, job } = started
    switch (job._tag) {
      case 'story.plan':
        return answer(
          feed,
          id,
          job._tag,
          Effect.flatMap(settings, (s) =>
            deps.writer.plan(s.writer, playersOf(job.players), job.lines),
          ),
        )
      case 'story.line':
        return lines(feed, [started], undefined)
      case 'grammar.exercises':
        return grammar(feed, [started], undefined)
      case 'grammar.report':
        return answer(
          feed,
          id,
          job._tag,
          deps.pool.remove(job.pool, job.exerciseId).pipe(Effect.as(null)),
        )
      case 'grammar.judge':
        return answer(
          feed,
          id,
          job._tag,
          Effect.flatMap(settings, (s) =>
            deps.writer.judgeWrite(s.writer, job.point, job.exercise, job.answer),
          ),
        )
      case 'reading.judge':
        return answer(
          feed,
          id,
          job._tag,
          Effect.gen(function* () {
            const s = yield* settings
            const wav = yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(job.wavBase64)
            return yield* judgePronunciation(
              deps.gemini,
              s.geminiKey,
              job.sentence,
              job.level,
              job.pos,
              wav,
            )
          }),
        )
      case 'reading.annotate':
        return answer(
          feed,
          id,
          job._tag,
          Effect.flatMap(settings, (s) => deps.writer.annotate(s.writer, job.sentences, job.level)),
        )
      case 'profile.level':
        return answer(
          feed,
          id,
          job._tag,
          saveLevel(job.userId, job.level).pipe(
            Effect.as(null),
            Effect.provideService(Sql, deps.d1),
          ),
        )
      case 'profile.lookups':
        return answer(
          feed,
          id,
          job._tag,
          saveLookups(job.userId, job.words).pipe(
            Effect.as(null),
            Effect.provideService(Sql, deps.d1),
          ),
        )
    }
  }

  /**
   * The line jobs of one plan, answered from one streamed script as Go's
   * `genScript` did: each job gets its line as soon as it arrives, and a job
   * whose line never came fails when the stream ends.
   */
  const lines = <R>(
    feed: Feed<R>,
    started: ReadonlyArray<Started>,
    state: TableState | undefined,
  ): Effect.Effect<void, never, R> => {
    const open = new Set(started.map((s) => s.id))
    const plan = state?.story.plan
    if (plan === undefined || state === undefined) {
      return failAll(feed, open, 'invalid', 'the plan for these lines is gone')
    }
    const answerLine = lineAnswerer(feed, turnsOf(started, state), open)
    return Effect.gen(function* () {
      const s = yield* Effect.result(settings)
      if (Result.isFailure(s)) return yield* failAll(feed, open, 'store', s.failure.message)
      const streamed = yield* deps.writer
        .scriptStream(s.success.writer, plan, playersOf(seatsOf(state)))
        .pipe(Stream.runForEach(answerLine), Effect.result)
      yield* Result.isFailure(streamed)
        ? failAll(feed, open, reasonOf(streamed.failure._tag), streamed.failure.message)
        : failAll(feed, open, 'model', 'the line could not be written')
    }).pipe(Effect.withSpan('Table.lines'))
  }

  /**
   * The question jobs of one grammar game, answered from the pools as Go's
   * `generateGrammar` did. Once every one has answered, if the game is still
   * the one they were for and any question was found, each pool of the point
   * is topped up: both kinds, for every level of the game's players.
   */
  const grammar = <R>(
    feed: Feed<R>,
    started: ReadonlyArray<Started>,
    state: TableState | undefined,
  ): Effect.Effect<void, never, R> =>
    Effect.gen(function* () {
      const s = yield* Effect.result(settings)
      const found = { value: false }
      const work: Array<Effect.Effect<void, never, R>> = []
      for (const { id, job } of started) {
        if (job._tag !== 'grammar.exercises') continue
        const take = Result.isFailure(s)
          ? Effect.fail(s.failure)
          : deps.pool.take(s.success.writer, job).pipe(Effect.map(noteFound(found)))
        work.push(answer(feed, id, job._tag, take))
      }
      yield* Effect.all(work, { concurrency: 'unbounded', discard: true })
      const point = state?.story.point
      if (Result.isFailure(s) || !found.value || point === undefined || state === undefined) return
      const now = yield* deps.current
      if (now.story.genId !== state.story.genId) return
      for (const level of levelsOf(state)) {
        yield* deps.pool.topUp(s.success.writer, point, level, 'choice')
        yield* deps.pool.topUp(s.success.writer, point, level, 'write')
      }
    }).pipe(Effect.withSpan('Table.grammar'))

  /**
   * The work for the jobs one step started: one task per job, except the line
   * jobs and the question jobs, which each share one task. The caller runs each
   * task in the background.
   */
  const tasks = <R>(
    feed: Feed<R>,
    jobs: ReadonlyArray<Started>,
    state: TableState,
  ): Array<Effect.Effect<void, never, R>> => {
    const lineJobs = jobs.filter((j) => j.job._tag === 'story.line')
    const questionJobs = jobs.filter((j) => j.job._tag === 'grammar.exercises')
    const out = jobs
      .filter((j) => j.job._tag !== 'story.line' && j.job._tag !== 'grammar.exercises')
      .map((j) => single(feed, j))
    if (lineJobs.length > 0) out.push(lines(feed, lineJobs, state))
    if (questionJobs.length > 0) out.push(grammar(feed, questionJobs, state))
    return out
  }

  return { tasks }
}

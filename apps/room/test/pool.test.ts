import { mockExercises, type Writer, type WriterSettings } from '@monogatari/ai'
import type { Exercise, GrammarPoint } from '@monogatari/rpc/content'
import type { JobOf } from '@monogatari/rpc/table'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { makePool, POOL_TARGET, poolKey } from '../src/pool.ts'
import { memorySql } from './sqlite.ts'

const point: GrammarPoint = {
  id: 'n4-te-shimau',
  level: 'N4',
  pattern: '〜てしまう',
  meaning: 'to end up doing',
  form: 'Vて + しまう',
}

const job = (count: number): JobOf<'grammar.exercises'> => ({
  _tag: 'grammar.exercises',
  point,
  level: 'N4',
  kind: 'choice',
  count,
  pool: `${point.id}@N4`,
})

const online: WriterSettings = { openRouter: 'key' }
const offline: WriterSettings = {}

/** A writer whose `exercises` writes fresh choice questions, like Go's batch of at least four. */
const fakeWriter = () => {
  const asked: Array<number> = []
  /** The ids of the questions each call was shown as already written. */
  const shown: Array<ReadonlyArray<string>> = []
  let next = 0
  const choice = (): Exercise => {
    next++
    return {
      _tag: 'Choice',
      id: `q${next}`,
      sentence: `文${next}＿＿`,
      options: ['a', 'b', 'c', 'd'],
      answer: 0,
      english: '',
      explanation: '',
      level: 'N4',
    }
  }
  const writer: Writer['Service'] = {
    plan: () => Effect.die('unused'),
    line: () => Effect.die('unused'),
    scriptStream: () => Stream.die('unused'),
    script: () => Effect.die('unused'),
    annotate: () => Effect.die('unused'),
    judgeWrite: () => Effect.die('unused'),
    exercises: (settings, _g, _level, kind, n, existing = []) =>
      Effect.sync(() => {
        if (settings.openRouter === undefined) return mockExercises(kind, n)
        asked.push(n)
        shown.push(existing.map((e) => e.id))
        return Array.from({ length: Math.min(Math.max(n, 4), 8) }, choice)
      }),
  }
  return { writer, asked, shown }
}

describe('question pool', () => {
  it.effect('writes the shortfall into the pool, then takes from it without writing', () =>
    Effect.gen(function* () {
      const { writer, asked } = fakeWriter()
      const pool = yield* makePool(memorySql(), writer)

      const first = yield* pool.take(online, job(3))
      assert.strictEqual(first.length, 3)
      assert.deepStrictEqual(asked, [3])
      // The batch of four is stored, and taking does not remove questions, as in Go.
      assert.strictEqual((yield* pool.list(poolKey(job(3)))).length, 4)

      const second = yield* pool.take(online, job(4))
      assert.strictEqual(second.length, 4)
      assert.deepStrictEqual(asked, [3])
    }),
  )

  it.effect('asks only for the questions the pool lacks', () =>
    Effect.gen(function* () {
      const { writer, asked } = fakeWriter()
      const pool = yield* makePool(memorySql(), writer)
      yield* pool.take(online, job(4))
      const taken = yield* pool.take(online, job(6))
      assert.deepStrictEqual(asked, [4, 2])
      assert.strictEqual(taken.length, 6)
      assert.strictEqual(new Set(taken.map((e) => e.id)).size, 6)
    }),
  )

  it.effect('tops a pool up to its target', () =>
    Effect.gen(function* () {
      const { writer, asked } = fakeWriter()
      const pool = yield* makePool(memorySql(), writer)
      yield* pool.take(online, job(2))
      yield* pool.topUp(online, point, 'N4', 'choice')
      assert.deepStrictEqual(asked, [2, POOL_TARGET.choice - 4])
      assert.strictEqual((yield* pool.list(poolKey(job(2)))).length, 12)
      yield* pool.topUp(online, point, 'N4', 'choice')
      assert.strictEqual((yield* pool.list(poolKey(job(2)))).length, POOL_TARGET.choice)
    }),
  )

  it.effect('shows the writer the questions the pool already has', () =>
    Effect.gen(function* () {
      const { writer, shown } = fakeWriter()
      const pool = yield* makePool(memorySql(), writer)
      yield* pool.take(online, job(4))
      yield* pool.take(online, job(5))
      assert.deepStrictEqual(shown, [[], ['q1', 'q2', 'q3', 'q4']])
    }),
  )

  it.effect('drops a reported question from its pool, and only from its pool', () =>
    Effect.gen(function* () {
      const { writer } = fakeWriter()
      const sql = memorySql()
      const pool = yield* makePool(sql, writer)
      yield* pool.take(online, job(4))
      const other = { ...job(4), pool: 'other@N4' }
      yield* pool.take(online, other)
      yield* pool.remove(`${point.id}@N4`, 'q2')
      const left = yield* pool.list(poolKey(job(4)))
      assert.deepStrictEqual(
        left.map((e) => e.id),
        ['q1', 'q3', 'q4'],
      )
      assert.strictEqual((yield* pool.list(poolKey(other))).length, 4)
      // A write question of the point is dropped too: the report covers every kind.
      yield* sql.run('INSERT INTO questions(pool, id, body) VALUES(?, ?, ?)', [
        `${point.id}@N4/write`,
        'w9',
        '{}',
      ])
      yield* pool.remove(`${point.id}@N4`, 'w9')
      assert.strictEqual(
        (yield* sql.all('SELECT id FROM questions WHERE id = ?', ['w9'])).length,
        0,
      )
    }),
  )

  it.effect('repeats questions from a thin pool rather than failing', () =>
    Effect.gen(function* () {
      const { writer } = fakeWriter()
      const pool = yield* makePool(memorySql(), writer)
      const taken = yield* pool.take(online, job(10))
      // One batch holds at most eight, so two repeat.
      assert.strictEqual(taken.length, 10)
      assert.strictEqual(new Set(taken.map((e) => e.id)).size, 8)
    }),
  )

  it.effect('plays the mock offline and leaves the pool alone', () =>
    Effect.gen(function* () {
      const { writer, asked } = fakeWriter()
      const pool = yield* makePool(memorySql(), writer)
      const taken = yield* pool.take(offline, job(3))
      yield* pool.topUp(offline, point, 'N4', 'choice')
      assert.strictEqual(taken.length, 3)
      assert.deepStrictEqual(asked, [])
      assert.strictEqual((yield* pool.list(poolKey(job(3)))).length, 0)
    }),
  )
})

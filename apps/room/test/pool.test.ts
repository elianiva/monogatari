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
    exercises: (settings, _g, _level, kind, n) =>
      Effect.sync(() => {
        if (settings.openRouter === undefined) return mockExercises(kind, n)
        asked.push(n)
        return Array.from({ length: Math.min(Math.max(n, 4), 8) }, choice)
      }),
  }
  return { writer, asked }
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
      yield* pool.topUp(online, job(2))
      assert.deepStrictEqual(asked, [2, POOL_TARGET.choice - 4])
      assert.strictEqual((yield* pool.list(poolKey(job(2)))).length, 12)
      yield* pool.topUp(online, job(2))
      assert.strictEqual((yield* pool.list(poolKey(job(2)))).length, POOL_TARGET.choice)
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
      yield* pool.topUp(offline, job(3))
      assert.strictEqual(taken.length, 3)
      assert.deepStrictEqual(asked, [])
      assert.strictEqual((yield* pool.list(poolKey(job(3)))).length, 0)
    }),
  )
})

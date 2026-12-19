import { describe, expect, test } from 'vitest'
import { must, viewerOf, newTable, makeLine, makePlan } from './support.ts'
import { GRACE_MS, LEFT_GRACE_MS, AUTO_NEXT_MS } from '@monogatari/rpc/table'

const A = viewerOf(1, 'Budi')
const B = viewerOf(2, 'Sari')
const C = viewerOf(3, 'Rina')

/** A playing story game with two players, lines ready, turn 0 open. */
const playing = () => {
  const t = newTable()
  t.connect(A)
  t.connect(B)
  t.act(A, { _tag: 'story.join' })
  t.act(B, { _tag: 'story.join' })
  t.act(A, { _tag: 'story.ready' })
  t.act(B, { _tag: 'story.ready' })
  const plan = must(t.pending('story.plan')[0])
  t.done(
    plan.id,
    'story.plan',
    makePlan([
      { index: 0, name: 'Budi', level: 'N5', pos: 'lower' },
      { index: 1, name: 'Sari', level: 'N5', pos: 'lower' },
    ]),
  )
  for (const job of t.pending('story.line')) t.done(job.id, 'story.line', makeLine())
  t.act(A, { _tag: 'story.brief', delta: 2 })
  t.act(B, { _tag: 'story.brief', delta: 2 })
  t.act(A, { _tag: 'story.ready' })
  t.act(B, { _tag: 'story.ready' })
  return t
}

describe('story game', () => {
  test('start needs two ready players and a plan, then the briefing, then play', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('lobby')
    t.connect(B)
    t.act(B, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('lobby')
    t.act(A, { _tag: 'story.ready' })
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('generating')
    expect(t.pending('story.plan')).toHaveLength(1)
  })

  test('line jobs answered out of order fill the turns their ids name', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    const out = t.act(B, { _tag: 'story.ready' })
    const plan = out.jobs.find(({ job }) => job._tag === 'story.plan')
    const after = t.done(
      must(plan).id,
      'story.plan',
      makePlan([
        { index: 0, name: 'Budi', level: 'N5', pos: 'lower' },
        { index: 1, name: 'Sari', level: 'N5', pos: 'lower' },
      ]),
    )
    const lines = after.jobs.flatMap(({ id, job }) =>
      job._tag === 'story.line' ? [{ id, line: job.line.index }] : [],
    )
    expect(lines.length).toBeGreaterThan(1)
    for (const { id, line } of lines.toReversed()) {
      t.done(id, 'story.line', { ...makeLine(), english: `line ${line}` })
    }
    for (const { line } of lines) {
      expect(must(t.state.story.turns[line]).data?.english).toBe(`line ${line}`)
    }
  })

  test('the turn goes in rotation through reorder, reading, quiz and result', () => {
    const t = playing()
    expect(t.state.story.phase).toBe('playing')
    expect(t.state.story.step).toBe('scene')
    expect(t.state.story.turn).toBe(0)
    // Not the active player: ignored.
    t.act(B, { _tag: 'story.begin' })
    expect(t.state.story.step).toBe('scene')
    t.act(A, { _tag: 'story.begin' })
    expect(t.state.story.step).toBe('reorder')
    const data = must(must(t.state.story.turns[0]).data)
    const order = must(data.acceptedOrders[1])
    for (const c of order) {
      t.act(B, { _tag: 'story.place', chunk: c })
      t.act(A, { _tag: 'story.place', chunk: c })
    }
    expect(t.state.story.placed).toEqual(order)
    t.act(A, { _tag: 'story.confirm' })
    expect(t.state.story.step).toBe('reading')
    t.act(A, { _tag: 'story.readDone' })
    t.act(A, { _tag: 'story.answer', option: 0 })
    t.act(A, { _tag: 'story.next' })
    expect(t.state.story.turn).toBe(1)
    expect(t.state.story.step).toBe('scene')
    expect(t.state.story.log).toEqual([
      { turn: 0, player: 0, correct: true, auto: false, skipped: false },
    ])
  })

  test('a wrong order marks the chunks, and unplacing clears the marks', () => {
    const t = playing()
    t.act(A, { _tag: 'story.begin' })
    for (const c of [3, 2, 1, 0]) t.act(A, { _tag: 'story.place', chunk: c })
    t.act(A, { _tag: 'story.confirm' })
    expect(t.state.story.step).toBe('reorder')
    expect(t.state.story.wrong.length).toBeGreaterThan(0)
    t.act(A, { _tag: 'story.unplace', chunk: 3 })
    expect(t.state.story.wrong).toEqual([])
  })

  test('the host can skip another player, not their own turn', () => {
    const t = playing()
    t.act(A, { _tag: 'story.skip' })
    expect(t.state.story.step).toBe('scene')
    t.act(B, { _tag: 'story.skip' })
    expect(t.state.story.step).toBe('scene')
    t.disconnect(A)
    t.act(B, { _tag: 'story.skip' })
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.auto).toBe(true)
    expect(t.state.story.log[0]).toMatchObject({ auto: true })
  })

  test('an offline player gets their turn played after the grace, then moves on', () => {
    const t = playing()
    t.disconnect(A)
    expect(t.state.deadlines.find((d) => d.kind === 'auto')?.at).toBe(t.now + GRACE_MS)
    t.wake(t.now + GRACE_MS)
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.auto).toBe(true)
    expect(t.state.story.log[0]).toMatchObject({ auto: true, correct: false })
    expect(t.state.deadlines.find((d) => d.kind === 'auto-next')?.at).toBe(t.now + AUTO_NEXT_MS)
    t.wake(t.now + AUTO_NEXT_MS)
    expect(t.state.story.turn).toBe(1)
  })

  test('auto-play still goes in rotation when the active player leaves mid-turn', () => {
    const t = playing()
    t.act(A, { _tag: 'story.leave' })
    expect(t.state.story.players).toHaveLength(2)
    expect(must(t.state.story.players[0]).left).toBe(true)
    expect(t.state.deadlines.find((d) => d.kind === 'auto')?.at).toBeLessThanOrEqual(
      t.now + LEFT_GRACE_MS,
    )
    t.wake(t.now + LEFT_GRACE_MS)
    expect(t.state.story.step).toBe('result')
    t.wake(t.now + LEFT_GRACE_MS + AUTO_NEXT_MS)
    expect(t.state.story.turn).toBe(1)
    // Turn 1 belongs to Sari, who is here.
    expect(must(t.state.story.players[1]).token).toBe('u2')
  })

  test('the ready vote resets when a level changes or a new player joins', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    expect(must(t.state.story.players[0]).ready).toBe(true)
    t.act(B, { _tag: 'story.level', level: 9 })
    expect(must(t.state.story.players[0]).ready).toBe(false)
    t.act(A, { _tag: 'story.ready' })
    t.connect(C)
    t.act(C, { _tag: 'story.join' })
    expect(must(t.state.story.players[0]).ready).toBe(false)
  })

  test('the host is the first online player and can kick later seats only', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    const bId = must(t.state.story.players[1]).id
    t.act(B, { _tag: 'story.kick', id: must(t.state.story.players[0]).id })
    expect(t.state.story.players).toHaveLength(2)
    t.act(A, { _tag: 'story.kick', id: bId })
    expect(t.state.story.players).toHaveLength(1)
  })

  test('host transfers to the next online player when the first leaves', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.connect(C)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(C, { _tag: 'story.join' })
    t.disconnect(A)
    // Before the seat times out, the host is the next online player, and B can kick C.
    const cId = must(t.state.story.players[2]).id
    t.act(B, { _tag: 'story.kick', id: cId })
    expect(t.state.story.players.map((p) => p.name)).toEqual(['Budi', 'Sari'])
    // A's seat drops after ten seconds offline.
    t.wake(t.now + 10_000)
    expect(t.state.story.players.map((p) => p.name)).toEqual(['Sari'])
  })

  test('the games-per-hour limit refuses to start and resets the vote', () => {
    const t = newTable()
    for (let i = 0; i < 10; i++) {
      t.connect(A)
      t.connect(B)
      t.act(A, { _tag: 'story.join' })
      t.act(B, { _tag: 'story.join' })
      t.act(A, { _tag: 'story.ready' })
      t.act(B, { _tag: 'story.ready' })
      const plan = must(t.pending('story.plan')[0])
      t.done(
        plan.id,
        'story.plan',
        makePlan([
          { index: 0, name: 'Budi', level: 'N5', pos: 'lower' },
          { index: 1, name: 'Sari', level: 'N5', pos: 'lower' },
        ]),
      )
      t.act(A, { _tag: 'story.abort' })
      t.setNow(t.now + 1)
    }
    t.act(A, { _tag: 'story.ready' })
    t.act(B, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('lobby')
    expect(t.state.story.error).toContain('Too many games')
    expect(t.state.story.players.every((p) => !p.ready)).toBe(true)
  })

  test('solo play needs solo on, and a second player turns it off', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('lobby')
    t.act(A, { _tag: 'story.ready' })
    t.act(A, { _tag: 'story.solo', on: true })
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('generating')

    const t2 = newTable()
    t2.connect(A)
    t2.connect(B)
    t2.act(A, { _tag: 'story.join' })
    t2.act(A, { _tag: 'story.solo', on: true })
    t2.act(B, { _tag: 'story.join' })
    expect(t2.state.story.solo).toBe(false)
    t2.act(A, { _tag: 'story.solo', on: true })
    expect(t2.state.story.solo).toBe(false)
  })

  test('a game nobody is connected to returns to the lobby and drops those who left', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.solo', on: true })
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('generating')
    t.act(A, { _tag: 'story.leave' })
    t.wake(t.now + GRACE_MS)
    expect(t.state.story.phase).toBe('lobby')
    expect(t.state.story.error).not.toBe('')
    expect(t.state.story.players).toHaveLength(0)
  })

  test('a failed plan returns to the lobby with the error', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    t.act(B, { _tag: 'story.ready' })
    t.fail(must(t.pending('story.plan')[0]).id, 'not json')
    expect(t.state.story.phase).toBe('lobby')
    expect(t.state.story.error).toContain('not json')
  })

  test('the host can end a running game; anyone can play again after it finishes', () => {
    const t = playing()
    t.act(B, { _tag: 'story.abort' })
    expect(t.state.story.phase).toBe('playing')
    t.act(A, { _tag: 'story.abort' })
    expect(t.state.story.phase).toBe('lobby')
    expect(t.state.story.error).toBe('The host ended the game.')
    expect(t.state.story.players).toHaveLength(2)
    expect(t.state.story.turns).toHaveLength(0)
  })

  test('a failed line is skipped and logged as skipped', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    t.act(B, { _tag: 'story.ready' })
    t.done(
      must(t.pending('story.plan')[0]).id,
      'story.plan',
      makePlan([
        { index: 0, name: 'Budi', level: 'N5', pos: 'lower' },
        { index: 1, name: 'Sari', level: 'N5', pos: 'lower' },
      ]),
    )
    const lines = t.pending('story.line')
    t.fail(must(lines[0]).id, 'bad line')
    for (const job of lines.slice(1)) t.done(job.id, 'story.line', makeLine())
    t.act(A, { _tag: 'story.startNow' })
    expect(t.state.story.phase).toBe('playing')
    expect(t.state.story.turn).toBe(1)
    expect(t.state.story.log[0]).toMatchObject({ turn: 0, skipped: true })
  })

  test('a game whose reading check is after the quiz reads after the answer', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.readCheck', check: 'after' })
    t.act(A, { _tag: 'story.ready' })
    t.act(B, { _tag: 'story.ready' })
    t.done(
      must(t.pending('story.plan')[0]).id,
      'story.plan',
      makePlan([
        { index: 0, name: 'Budi', level: 'N5', pos: 'lower' },
        { index: 1, name: 'Sari', level: 'N5', pos: 'lower' },
      ]),
    )
    for (const job of t.pending('story.line')) t.done(job.id, 'story.line', makeLine())
    t.act(A, { _tag: 'story.startNow' })
    t.act(A, { _tag: 'story.begin' })
    for (const c of [0, 1, 2, 3]) t.act(A, { _tag: 'story.place', chunk: c })
    t.act(A, { _tag: 'story.confirm' })
    expect(t.state.story.step).toBe('quiz')
    t.act(A, { _tag: 'story.answer', option: 0 })
    t.act(A, { _tag: 'story.next' })
    expect(t.state.story.turn).toBe(0)
    expect(t.state.story.step).toBe('reading')
    // The player leaves; the host skips the reading. The turn ends without a second log entry.
    t.disconnect(A)
    t.act(B, { _tag: 'story.skip' })
    expect(t.state.story.turn).toBe(1)
    expect(t.state.story.log).toHaveLength(1)
    expect(must(t.state.story.log[0]).auto).toBe(false)
  })

  test('a reconnect does not stop the timer that moves an auto-played turn on', () => {
    const t = playing()
    t.disconnect(A)
    t.act(B, { _tag: 'story.skip' })
    expect(t.state.story.step).toBe('result')
    const armed = t.state.deadlines.find((d) => d.kind === 'auto-next')
    expect(armed).toBeDefined()
    t.disconnect(B)
    t.connect(B)
    expect(t.state.deadlines.find((d) => d.kind === 'auto-next')).toBeDefined()
  })
})

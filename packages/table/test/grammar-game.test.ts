import { describe, expect, test } from 'vitest'
import { grammarPoints } from '../src/grammar.ts'
import { must, viewerOf, newTable, makeChoice, makeWrite } from './support.ts'

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const A = viewerOf(1, 'Budi')
const B = viewerOf(2, 'Sari')

/** Opens a lobby with the host alone, in grammar mode with the first point. */
const grammarLobby = () => {
  const t = newTable()
  t.connect(A)
  t.act(A, { _tag: 'story.join' })
  t.act(A, { _tag: 'story.mode', mode: 'grammar' })
  return t
}

const firstPoint = must(grammarPoints[0])

describe('grammar game', () => {
  test('the lists hold 800 points or more', () => {
    expect(grammarPoints.length).toBeGreaterThanOrEqual(800)
  })

  test('a grammar game needs a point and asks for questions per level and kind', () => {
    const t = grammarLobby()
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('lobby')
    t.act(A, { _tag: 'story.ready' })
    t.act(A, { _tag: 'story.point', id: firstPoint.id })
    expect(t.state.story.point?.id).toBe(firstPoint.id)
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('briefing')
    const jobs = t.pending('grammar.exercises')
    // One solo player at Low N5: 8 turns, kinds choice, choice, write, ...
    expect(jobs.flatMap((j) => (j.pool === undefined ? [] : [j.pool])).sort(byString)).toEqual([
      `${firstPoint.id}@N5/choice`,
      `${firstPoint.id}@N5/write`,
    ])
  })

  test('the turn alternates choice and write, and a written answer is judged', () => {
    const t = grammarLobby()
    t.act(A, { _tag: 'story.point', id: firstPoint.id })
    t.act(A, { _tag: 'story.ready' })
    const jobs = t.pending('grammar.exercises')
    const choiceJob = must(jobs.find((j) => j.pool?.endsWith('/choice')))
    const writeJob = must(jobs.find((j) => j.pool?.endsWith('/write')))
    // 8 turns: 5 choice (0,1,3,4,6) and 3 write (2,5,7)
    t.done(choiceJob.id, 'grammar.exercises', [
      makeChoice('c1'),
      makeChoice('c2'),
      makeChoice('c3'),
      makeChoice('c4'),
      makeChoice('c5'),
    ])
    t.done(writeJob.id, 'grammar.exercises', [makeWrite('w1'), makeWrite('w2'), makeWrite('w3')])
    t.act(A, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('playing')
    expect(t.state.story.step).toBe('quiz')
    const ex = must(t.state.story.turns[0]).exercise
    expect(ex?._tag).toBe('Choice')
    if (ex?._tag !== 'Choice') return
    t.act(A, { _tag: 'story.answer', option: ex.answer })
    expect(t.state.story.step).toBe('result')
    t.act(A, { _tag: 'story.next' })
    t.act(A, { _tag: 'story.answer', option: 0 })
    t.act(A, { _tag: 'story.next' })
    // Turn 2 is a write.
    expect(t.state.story.turn).toBe(2)
    expect(t.state.story.step).toBe('write')
    t.act(A, { _tag: 'story.write', text: '  ほんを よみます  ' })
    expect(t.state.story.step).toBe('judging')
    expect(t.state.story.text).toBe('ほんを よみます')
    const judge = must(t.pending('grammar.judge')[0])
    t.done(judge.id, 'grammar.judge', {
      ok: true,
      fixed: 'ほんをよみます',
      feedback: 'Good.',
      checked: true,
    })
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.verdict?.ok).toBe(true)
    expect(t.state.story.log.at(-1)).toMatchObject({ turn: 2, correct: true, skipped: false })
  })

  test('an unchecked written answer is logged as skipped and earns no star', () => {
    const t = grammarLobby()
    t.act(A, { _tag: 'story.point', id: firstPoint.id })
    t.act(A, { _tag: 'story.ready' })
    const jobs = t.pending('grammar.exercises')
    t.done(must(jobs.find((j) => j.pool?.endsWith('/choice'))).id, 'grammar.exercises', [
      makeChoice('c1'),
      makeChoice('c2'),
      makeChoice('c3'),
      makeChoice('c4'),
      makeChoice('c5'),
    ])
    t.done(must(jobs.find((j) => j.pool?.endsWith('/write'))).id, 'grammar.exercises', [
      makeWrite('w1'),
      makeWrite('w2'),
      makeWrite('w3'),
    ])
    t.act(A, { _tag: 'story.ready' })
    t.act(A, { _tag: 'story.answer', option: 1 })
    t.act(A, { _tag: 'story.next' })
    t.act(A, { _tag: 'story.answer', option: 1 })
    t.act(A, { _tag: 'story.next' })
    t.act(A, { _tag: 'story.write', text: 'ほんをよみます' })
    t.fail(must(t.pending('grammar.judge')[0]).id, 'timeout')
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.verdict?.checked).toBe(false)
    expect(t.state.story.log.at(-1)).toMatchObject({ correct: false, skipped: true, auto: false })
  })

  test('a report marks the question so it is not asked again', () => {
    const t = grammarLobby()
    t.act(A, { _tag: 'story.point', id: firstPoint.id })
    t.act(A, { _tag: 'story.ready' })
    const jobs = t.pending('grammar.exercises')
    t.done(must(jobs.find((j) => j.pool?.endsWith('/choice'))).id, 'grammar.exercises', [
      makeChoice('c1'),
      makeChoice('c2'),
      makeChoice('c3'),
      makeChoice('c4'),
      makeChoice('c5'),
    ])
    t.done(must(jobs.find((j) => j.pool?.endsWith('/write'))).id, 'grammar.exercises', [
      makeWrite('w1'),
      makeWrite('w2'),
      makeWrite('w3'),
    ])
    t.act(A, { _tag: 'story.ready' })
    // Before the answer the turn is not at its result, so a report does not count.
    t.act(A, { _tag: 'story.report' })
    expect(t.state.story.reports).toEqual([])
    expect(t.jobs.filter((j) => j._tag === 'grammar.report')).toEqual([])
    t.act(A, { _tag: 'story.answer', option: 1 })
    t.act(A, { _tag: 'story.report' })
    expect(t.state.story.reports).toEqual(['c1'])
    expect(t.lastJob('grammar.report')).toEqual({
      _tag: 'grammar.report',
      pool: `${firstPoint.id}@N5`,
      exerciseId: 'c1',
    })
    // A second report of the same question counts once, as in Go.
    t.act(A, { _tag: 'story.report' })
    expect(t.jobs.filter((j) => j._tag === 'grammar.report')).toHaveLength(1)
    // A watcher cannot report.
    t.connect(B)
    t.act(A, { _tag: 'story.next' })
    t.act(A, { _tag: 'story.answer', option: 1 })
    t.act(B, { _tag: 'story.report' })
    expect(t.jobs.filter((j) => j._tag === 'grammar.report')).toHaveLength(1)
    // Its null result is accepted and changes nothing.
    const report = must(t.pending('grammar.report')[0])
    const before = t.state.story
    t.done(report.id, 'grammar.report', null)
    expect(t.state.story).toEqual(before)
  })

  test('when no question can be written the game returns to the lobby', () => {
    const t = grammarLobby()
    t.act(A, { _tag: 'story.point', id: firstPoint.id })
    t.act(A, { _tag: 'story.ready' })
    for (const job of t.pending('grammar.exercises')) t.fail(job.id, 'nope')
    expect(t.state.story.phase).toBe('lobby')
    expect(t.state.story.error).toContain('Question generation failed')
  })

  test('two players at different levels ask each level for its own questions', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.level', level: 9 }) // Mid N2
    t.act(A, { _tag: 'story.point', id: firstPoint.id })
    t.act(A, { _tag: 'story.ready' })
    t.act(B, { _tag: 'story.ready' })
    const pools = t
      .pending('grammar.exercises')
      .map((j) => must(j.pool))
      .sort(byString)
    expect(pools).toEqual(
      [
        `${firstPoint.id}@N2/choice`,
        `${firstPoint.id}@N2/write`,
        `${firstPoint.id}@N5/choice`,
        `${firstPoint.id}@N5/write`,
      ].sort(byString),
    )
  })
})

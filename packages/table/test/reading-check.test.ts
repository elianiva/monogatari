import { describe, expect, test } from 'vitest'
import { viewerOf, newTable, makeLine, makePlan, must } from './support.ts'
import { AUTO_NEXT_MS, GRACE_MS } from '@monogatari/rpc/table'
import { stepTable } from '../src/table.ts'
import { viewFor } from '../src/view.ts'

const A = viewerOf(1, 'Budi')
const B = viewerOf(2, 'Sari')

const playing = (readCheck: 'off' | 'before' | 'after') => {
  const t = newTable()
  t.connect(A)
  t.connect(B)
  t.act(A, { _tag: 'story.join' })
  t.act(B, { _tag: 'story.join' })
  t.act(A, { _tag: 'story.readCheck', check: readCheck })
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
  return t
}

/** A RIFF WAV header with enough bytes after it. */
const clip = (): string => {
  const bytes = new Uint8Array(100)
  bytes.set([0x52, 0x49, 0x46, 0x46])
  let out = ''
  for (const b of bytes) out += String.fromCharCode(b)
  return btoa(out)
}

describe('reading check', () => {
  test('before the quiz: Record, Submit, judge, then the quiz', () => {
    const t = playing('before')
    expect(t.state.story.step).toBe('reading')
    // Not a WAV: ignored.
    t.act(A, {
      _tag: 'story.reading',
      wavBase64: btoa('not a wav file at all, but long enough to pass a size check'),
    })
    expect(t.state.story.step).toBe('reading')
    // Another player cannot submit for the active one.
    t.act(B, { _tag: 'story.reading', wavBase64: clip() })
    expect(t.state.story.step).toBe('reading')
    t.act(A, { _tag: 'story.reading', wavBase64: clip() })
    expect(t.state.story.step).toBe('hearing')
    const job = must(t.pending('reading.judge')[0])
    const sent = t.lastJob('reading.judge')
    expect(sent?._tag === 'reading.judge' && sent.level).toBe('N5')
    t.done(job.id, 'reading.judge', {
      score: 72,
      heard: 'わたしは',
      summary: 'Good',
      tips: [],
      checked: true,
    })
    expect(t.state.story.step).toBe('heard')
    expect(viewFor(t.state, A).story.turnState?.pron?.score).toBe(72)
    // Everyone sees the verdict; the player continues.
    expect(viewFor(t.state, B).story.turnState?.pron?.score).toBe(72)
    t.act(A, { _tag: 'story.readDone' })
    expect(t.state.story.step).toBe('quiz')
  })

  test('skip the reading check moves to the quiz without a verdict', () => {
    const t = playing('before')
    t.act(A, { _tag: 'story.readDone' })
    expect(t.state.story.step).toBe('quiz')
  })

  test('after the quiz: the reading comes after the answer and the turn ends after it', () => {
    const t = playing('after')
    expect(t.state.story.step).toBe('quiz')
    t.act(A, { _tag: 'story.answer', option: 0 })
    t.act(A, { _tag: 'story.next' })
    expect(t.state.story.step).toBe('reading')
    t.act(A, { _tag: 'story.readDone' })
    expect(t.state.story.turn).toBe(1)
  })

  test('an offline player with the check before gets the quiz answered after the grace', () => {
    const t = playing('before')
    t.disconnect(A)
    t.wake(t.now + GRACE_MS)
    // Auto-play skips the reading aloud, fills the quiz, and shows the result for a few seconds.
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.auto).toBe(true)
    expect(t.state.story.log[0]).toMatchObject({ auto: true, turn: 0 })
    t.wake(t.now + AUTO_NEXT_MS)
    expect(t.state.story.turn).toBe(1)
  })

  test('an offline player in the hearing step gets the turn played for them after the grace', () => {
    const t = playing('before')
    t.act(A, { _tag: 'story.reading', wavBase64: clip() })
    t.disconnect(A)
    t.wake(t.now + GRACE_MS)
    // The judge never answers: the turn is played for the absent player instead of hanging.
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.auto).toBe(true)
  })
})

describe('determinism', () => {
  test('the same state, event, time, and seed give the same result', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    const event = { _tag: 'Intent' as const, viewer: A, intent: { _tag: 'story.join' as const } }
    const one = stepTable(t.state, event, { now: 5000, seed: 'abc' })
    const two = stepTable(t.state, event, { now: 5000, seed: 'abc' })
    expect(JSON.stringify(one)).toBe(JSON.stringify(two))
    const other = stepTable(
      t.state,
      { _tag: 'Intent', viewer: { ...A, userId: 99, name: 'X' }, intent: { _tag: 'story.join' } },
      { now: 5000, seed: 'abc' },
    )
    expect(other.state.story.players[other.state.story.players.length - 1]?.id).not.toBe(
      one.state.story.players[0]?.id,
    )
  })
})

import { describe, expect, test } from 'vitest'
import { must, viewerOf, newTable, makeLine, storyToBriefing } from './support.ts'
import { viewFor } from '../src/view.ts'

const A = viewerOf(1, 'Budi')
const B = viewerOf(2, 'Sari')
const C = viewerOf(3, 'Rina')
const ADMIN = viewerOf(null, 'Root', '', true)
const VISITOR = viewerOf(null, 'Visitor')

/** A playing story game for A and B, turn 0 (A's) open, with the admin watching unseated. */
const playing = () => {
  const t = newTable()
  storyToBriefing(t, A, B)
  for (const job of t.pending('story.line')) t.done(job.id, 'story.line', makeLine())
  t.act(A, { _tag: 'story.brief', delta: 2 })
  t.act(B, { _tag: 'story.brief', delta: 2 })
  t.act(A, { _tag: 'story.ready' })
  t.act(B, { _tag: 'story.ready' })
  t.connect(ADMIN)
  return t
}

/** A lobby with A, B, and C seated and the admin watching unseated. */
const lobby = () => {
  const t = newTable()
  for (const v of [A, B, C, ADMIN]) t.connect(v)
  for (const v of [A, B, C]) t.act(v, { _tag: 'story.join' })
  return t
}

describe('the admin moderates', () => {
  test('the admin, not seated, skips a turn and ends a running story', () => {
    const t = playing()
    expect(t.state.story.phase).toBe('playing')
    expect(t.state.story.players.some((p) => p.token === 'a')).toBe(false)
    t.act(ADMIN, { _tag: 'story.skip' })
    expect(t.state.story.step).toBe('result')
    expect(t.state.story.log[0]).toMatchObject({ auto: true })
    t.act(ADMIN, { _tag: 'story.abort' })
    expect(t.state.story.phase).toBe('lobby')
  })

  test('a non-host student and a visitor cannot skip or end the story', () => {
    const t = playing()
    t.connect(VISITOR)
    for (const v of [B, VISITOR]) {
      t.act(v, { _tag: 'story.skip' })
      t.act(v, { _tag: 'story.abort' })
    }
    expect(t.state.story.phase).toBe('playing')
    expect(t.state.story.step).toBe('scene')
  })

  test('the admin kicks a lobby player; a non-host student cannot', () => {
    const t = lobby()
    const cId = must(t.state.story.players[2]).id
    t.act(B, { _tag: 'story.kick', id: cId })
    expect(t.state.story.players).toHaveLength(3)
    t.act(ADMIN, { _tag: 'story.kick', id: cId })
    expect(t.state.story.players.map((p) => p.name)).toEqual(['Budi', 'Sari'])
  })

  test('the admin, not reading, ends a reading; a non-host reader cannot', () => {
    const t = newTable()
    for (const v of [A, B, ADMIN]) t.connect(v)
    t.act(A, { _tag: 'read.join' })
    t.act(B, { _tag: 'read.join' })
    t.act(A, { _tag: 'read.start', text: '駅で待つ。' })
    expect(t.state.read.phase).toBe('annotating')
    t.act(B, { _tag: 'read.end' })
    expect(t.state.read.phase).toBe('annotating')
    t.act(ADMIN, { _tag: 'read.end' })
    expect(t.state.read.phase).toBe('lobby')
  })

  test('the crown stays on the first online player while the admin sees the controls', () => {
    const t = lobby()
    const admin = viewFor(t.state, ADMIN).story
    expect(admin.host).toBe(false)
    expect(admin.moderator).toBe(true)
    expect(admin.hostName).toBe('Budi')
    expect(admin.seats.map((s) => s.host)).toEqual([true, false, false])
    expect(admin.seats.map((s) => s.canKick)).toEqual([true, true, true])

    const host = viewFor(t.state, A).story
    expect(host.host).toBe(true)
    expect(host.moderator).toBe(true)

    const student = viewFor(t.state, B).story
    expect(student.moderator).toBe(false)
    expect(student.seats.every((s) => !s.canKick)).toBe(true)

    t.act(A, { _tag: 'read.join' })
    expect(viewFor(t.state, ADMIN).read.moderator).toBe(true)
    expect(viewFor(t.state, ADMIN).read.host).toBe(false)
    expect(viewFor(t.state, B).read.moderator).toBe(false)
  })
})

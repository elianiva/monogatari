import { describe, expect, test } from 'vitest'
import { Schema } from 'effect'
import { ReadingSentence } from '@monogatari/rpc/content'
import { TableView } from '@monogatari/rpc/table'
import type { ReadView } from '@monogatari/rpc/table'
import { must, viewerOf, newTable, makeLine, makePlan } from './support.ts'
import { viewFor } from '../src/view.ts'

const A = viewerOf(1, 'Budi')
const B = viewerOf(2, 'Sari')
const WATCHER = viewerOf(null, 'Visitor')
const ADMIN = viewerOf(null, 'Root', '', true)

const playing = () => {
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
  for (const job of t.pending('story.line')) t.done(job.id, 'story.line', makeLine())
  t.act(A, { _tag: 'story.brief', delta: 2 })
  t.act(B, { _tag: 'story.brief', delta: 2 })
  t.act(A, { _tag: 'story.ready' })
  t.act(B, { _tag: 'story.ready' })
  return t
}

const word = (r: ReadView, wordIndex = 0) => must(must(r.sentences[0]).words[wordIndex])

describe('view', () => {
  test('every view decodes as TableView', () => {
    const t = playing()
    t.act(A, { _tag: 'story.begin' })
    for (const v of [A, B, WATCHER, ADMIN, viewerOf(9, 'Late', '', false)]) {
      const view = viewFor(t.state, v)
      expect(() => Schema.decodeSync(TableView)(structuredClone(view))).not.toThrow()
    }
  })

  test("a viewer never sees another viewer's token or switches", () => {
    const t = playing()
    t.act(A, { _tag: 'story.furi' })
    t.act(A, { _tag: 'story.open', open: { log: true, en: false, tr: false, pick: false } })
    const viewed = JSON.stringify(viewFor(t.state, B))
    expect(viewed).not.toContain('u1')
    expect(viewed).not.toContain('u2')
    expect(viewFor(t.state, B).switches.furiHidden).toBe(false)
    expect(viewFor(t.state, B).switches.open.log).toBe(false)
    expect(viewFor(t.state, A).switches.furiHidden).toBe(true)
    expect(viewFor(t.state, A).switches.open.log).toBe(true)
  })

  test('the active player sees mine; the other player and a watcher do not', () => {
    const t = playing()
    expect(viewFor(t.state, A).story.turn?.mine).toBe(true)
    expect(viewFor(t.state, B).story.turn?.mine).toBe(false)
    expect(viewFor(t.state, WATCHER).story.turn?.mine).toBe(false)
    expect(viewFor(t.state, WATCHER).story.seated).toBe(false)
    expect(viewFor(t.state, A).story.host).toBe(true)
    expect(viewFor(t.state, B).story.hostName).toBe('Budi')
  })

  test('the host sees canKick on other seats; others see it nowhere', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    expect(viewFor(t.state, A).story.seats.map((s) => s.canKick)).toEqual([false, true])
    expect(viewFor(t.state, B).story.seats.map((s) => s.canKick)).toEqual([false, false])
  })

  test('the reading help settings are per viewer: furigana, grammar, English, peek', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'read.join' })
    t.act(B, { _tag: 'read.join' })
    t.act(A, { _tag: 'read.start', text: '駅で待つ。' })
    const ann = Schema.decodeSync(ReadingSentence)({
      words: [
        { segs: [{ text: '駅', reading: 'えき' }], gloss: 'station', level: 'N5' },
        { segs: [{ text: 'で' }], gloss: '', level: '' },
        { segs: [{ text: '待', reading: 'ま' }], gloss: '', level: '' },
        { segs: [{ text: 'つ' }], gloss: '', level: '' },
        { segs: [{ text: '。' }], gloss: '', level: '' },
      ],
      en: 'Wait at the station.',
      grammar: [{ pattern: '〜で', level: 'N5', meaning: 'at', note: 'place', from: 0, to: 1 }],
    })
    t.done(must(t.pending('reading.annotate')[0]).id, 'reading.annotate', [ann])
    expect(t.state.read.phase).toBe('reading')

    // Both start with furigana on, grammar on, English off.
    const a0 = viewFor(t.state, A).read
    const b0 = viewFor(t.state, B).read
    expect(word(a0).furigana).toBeDefined()
    expect(must(a0.sentences[0]).grammar).toHaveLength(1)
    expect(must(a0.sentences[0]).en).toBe('')

    // A turns furigana to above-my-level (N5 word: hidden), grammar off, English on; peeks the word.
    t.act(A, { _tag: 'read.furi', furi: 'above' })
    t.act(A, { _tag: 'read.grammar', on: false })
    t.act(A, { _tag: 'read.en', on: true })
    t.act(A, { _tag: 'read.tap', id: 0 }) // stuck mark on own turn
    t.act(A, { _tag: 'read.tap', id: 0 }) // now opens
    const a1 = viewFor(t.state, A).read
    const b1 = viewFor(t.state, B).read
    expect(word(a1).furigana).toBeUndefined()
    expect(must(a1.sentences[0]).grammar).toEqual([])
    expect(must(a1.sentences[0]).en).toBe('Wait at the station.')
    expect(word(a1).peek).toBe(true)
    // B sees furigana, grammar, no English, no peek; but sees the stuck mark.
    expect(word(b1).furigana).toBeDefined()
    expect(must(b1.sentences[0]).grammar).toHaveLength(1)
    expect(must(b1.sentences[0]).en).toBe('')
    expect(word(b1).peek).toBe(false)
    expect(word(b1).stuck).toBe(true)
    expect(b0.sentences[0]?.words[0]?.lookedUp).toBe(false)
    // A watcher has no furigana peek and defaults: above means N5.
    const w = viewFor(t.state, WATCHER).read
    expect(w.seated).toBe(false)
    expect(w.myLevel).toBe('N5')
  })

  test("a watcher cannot see the host's picker state or another viewer's peek", () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.mode', mode: 'grammar' })
    t.act(A, { _tag: 'story.open', open: { log: false, en: false, tr: false, pick: true } })
    expect(viewFor(t.state, A).story.pickerOpen).toBe(true)
    expect(viewFor(t.state, B).story.pickerOpen).toBe(false)
    expect(viewFor(t.state, WATCHER).story.pickerOpen).toBe(false)
  })

  test('present lists everyone with the Room open, once each, and flags the viewer', () => {
    const t = newTable()
    t.connect(A)
    t.connect(WATCHER)
    t.act(A, { _tag: 'story.join' })
    const view = viewFor(t.state, WATCHER)
    expect(view.present).toEqual([
      { name: 'Budi', level: 'Low N5', you: false },
      { name: 'Visitor', level: 'Low N5', you: true },
    ])
    // When nobody else is here and nothing is under way, the table is idle.
    const t2 = newTable()
    t2.connect(WATCHER)
    expect(viewFor(t2.state, WATCHER).idle).toBe(true)
    expect(viewFor(t2.state, WATCHER).activity).toBe('idle')
    expect(viewFor(t.state, WATCHER).idle).toBe(false)
  })

  test('a grammar turn shows the question, then the verdict once judged', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.point', id: 'n5-0278a89d' })
    t.act(A, { _tag: 'story.ready' })
    const jobs = t.pending('grammar.exercises')
    const choice = must(jobs.find((j) => j.pool?.endsWith('/choice')))
    const write = must(jobs.find((j) => j.pool?.endsWith('/write')))
    t.done(choice.id, 'grammar.exercises', [
      {
        _tag: 'Choice',
        id: 'c1',
        sentence: '毎日[まいにち]＿＿行[い]きます。',
        options: ['を', 'へ', 'が', 'と'],
        answer: 1,
        english: 'x',
        explanation: 'e',
        level: 'N5',
      },
      {
        _tag: 'Choice',
        id: 'c2',
        sentence: '＿＿です。',
        options: ['a', 'b', 'c', 'd'],
        answer: 0,
        english: 'x',
        explanation: 'e',
        level: 'N5',
      },
      {
        _tag: 'Choice',
        id: 'c3',
        sentence: '＿＿です。',
        options: ['a', 'b', 'c', 'd'],
        answer: 0,
        english: 'x',
        explanation: 'e',
        level: 'N5',
      },
      {
        _tag: 'Choice',
        id: 'c4',
        sentence: '＿＿です。',
        options: ['a', 'b', 'c', 'd'],
        answer: 0,
        english: 'x',
        explanation: 'e',
        level: 'N5',
      },
      {
        _tag: 'Choice',
        id: 'c5',
        sentence: '＿＿です。',
        options: ['a', 'b', 'c', 'd'],
        answer: 0,
        english: 'x',
        explanation: 'e',
        level: 'N5',
      },
    ])
    t.done(write.id, 'grammar.exercises', [])
    t.act(A, { _tag: 'story.ready' })
    const before = viewFor(t.state, A).story
    expect(before.grammar?.exercise?.id).toBe('c1')
    expect(before.grammar?.exercise?.shown.text).toBe('毎日＿＿行きます。')
    expect(before.grammar?.exercise?.done.text).toBe('毎日へ行きます。')
    expect(before.grammar?.reported).toBe(false)
    expect(before.turnState).toBeUndefined()
    t.act(A, { _tag: 'story.answer', option: 1 })
    t.act(A, { _tag: 'story.report' })
    const after = viewFor(t.state, A).story
    expect(after.turnState).toBeUndefined()
    expect(after.grammar?.reported).toBe(true)
  })
})

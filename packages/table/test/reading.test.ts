import { describe, expect, test } from 'vitest'
import { Schema } from 'effect'
import { ReadingSentence } from '@monogatari/rpc/content'
import { must, viewerOf, newTable } from './support.ts'
import { splitSentences, wordId } from '../src/reading.ts'
import { GRACE_MS } from '@monogatari/rpc/table'

const A = viewerOf(1, 'Budi')
const B = viewerOf(2, 'Sari')

type WordSpec = { segs: Array<{ text: string; reading?: string }>; gloss?: string; level?: string }

/** Builds an annotation sentence from words; a plain string has no help. */
const ann = (
  words: Array<string | WordSpec>,
  en = 'x',
  grammar: Array<{
    pattern: string
    level: string
    meaning: string
    note: string
    from: number
    to: number
  }> = [],
) =>
  Schema.decodeSync(ReadingSentence)({
    words: words.map((w) =>
      typeof w === 'string'
        ? { segs: [{ text: w }], gloss: '', level: '' }
        : { segs: w.segs, gloss: w.gloss ?? '', level: w.level ?? '' },
    ),
    en,
    grammar,
  })

const kanji = (text: string, reading: string, gloss: string, level = 'N5'): WordSpec => ({
  segs: [{ text, reading }],
  gloss,
  level,
})
const W = (text: string): WordSpec => ({ segs: [{ text }] })

/** A reading started by A with three short sentences, annotations answered. */
const reading = () => {
  const t = newTable()
  t.connect(A)
  t.connect(B)
  t.act(A, { _tag: 'read.join' })
  t.act(B, { _tag: 'read.join' })
  t.act(A, { _tag: 'read.start', text: '駅で待つ。山に行く。川を見る。' })
  for (const job of t.pending('reading.annotate')) {
    const from = must(job.from)
    const sents = t.state.read.sentences.slice(from, from + must(job.count))
    t.done(
      job.id,
      'reading.annotate',
      sents.map((s) =>
        s.raw.startsWith('駅')
          ? ann(
              [kanji('駅', 'えき', 'station'), W('で'), kanji('待', 'ま', ''), W('つ'), W('。')],
              'Wait',
              [{ pattern: '〜で', level: 'N5', meaning: 'at', note: 'place', from: 0, to: 1 }],
            )
          : s.raw.startsWith('山')
            ? ann([
                kanji('山', 'やま', 'mountain'),
                W('に'),
                kanji('行', 'い', ''),
                W('く'),
                W('。'),
              ])
            : ann([kanji('川', 'かわ', 'river'), W('を'), kanji('見', 'み', ''), W('る'), W('。')]),
      ),
    )
  }
  return t
}

describe('reading', () => {
  test('splits a text after sentence marks and line breaks', () => {
    expect(splitSentences('「おはよう！」と言った。今日は晴れ？\n\n  雨です  \nEnd!')).toEqual([
      '「おはよう！」',
      'と言った。',
      '今日は晴れ？',
      '雨です',
      'End!',
    ])
  })

  test('the host pastes text, annotations arrive in batches, and readers take turns', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'read.join' })
    t.act(B, { _tag: 'read.join' })
    // Not the host: ignored.
    t.act(B, { _tag: 'read.start', text: '駅で待つ。' })
    expect(t.state.read.phase).toBe('lobby')
    t.act(A, { _tag: 'read.start', text: '駅で待つ。山に行く。川を見る。' })
    expect(t.state.read.phase).toBe('annotating')
    expect(t.pending('reading.annotate')).toHaveLength(1)
    // The first batch makes the reading start.
    const job = must(t.pending('reading.annotate')[0])
    t.done(job.id, 'reading.annotate', [
      ann([kanji('駅', 'えき', 'station'), W('で'), kanji('待', 'ま', ''), W('つ'), W('。')]),
      ann([kanji('山', 'やま', 'mountain'), W('に'), kanji('行', 'い', ''), W('く'), W('。')]),
      ann([kanji('川', 'かわ', 'river'), W('を'), kanji('見', 'み', ''), W('る'), W('。')]),
    ])
    expect(t.state.read.phase).toBe('reading')
    // Turn 0 is Budi's; Sari cannot end it, and she is not the host.
    t.act(B, { _tag: 'read.done' })
    expect(t.state.read.current).toBe(0)
    t.act(A, { _tag: 'read.done' })
    expect(t.state.read.current).toBe(1)
    // Budi is host and can skip Sari's sentence.
    t.act(A, { _tag: 'read.done' })
    expect(t.state.read.current).toBe(2)
    t.act(A, { _tag: 'read.done' })
    expect(t.state.read.phase).toBe('finished')
    // With two readers and three sentences, Budi reads 0 and 2 and Sari's sentence 1 was skipped by Budi.
    expect(t.state.read.readers.find((r) => r.token === 'u1')?.read).toBe(2)
    expect(t.state.read.readers.find((r) => r.token === 'u2')?.read).toBe(0)
  })

  test('a reader tap marks stuck first, lookups are credited and saved on finish', () => {
    const t = reading()
    const kanji = wordId(0, 0) // 駅
    // On his own sentence, Budi's first tap marks the word stuck for the table.
    t.act(A, { _tag: 'read.tap', id: kanji })
    expect(t.state.read.stuck).toEqual([{ word: kanji, name: 'Budi' }])
    expect(t.state.read.prefs.find((p) => p.token === 'u1')?.prefs.peek).toBe(-1)
    // Sari looks it up to help; Budi's second tap opens it too.
    t.act(B, { _tag: 'read.tap', id: kanji })
    t.act(A, { _tag: 'read.tap', id: kanji })
    expect(t.state.read.prefs.find((p) => p.token === 'u1')?.prefs.peek).toBe(kanji)
    expect(t.state.read.looks).toEqual([{ word: kanji, tokens: ['u2', 'u1'] }])
    t.act(A, { _tag: 'read.done' })
    // The turn passes to Sari with a clean stuck list.
    expect(t.state.read.current).toBe(1)
    expect(t.state.read.stuck).toEqual([])
    t.act(A, { _tag: 'read.end' })
    expect(t.state.read.phase).toBe('finished')
    // Each profile lookup save carries only that reader's words.
    const saves = t.jobs.filter((j) => j._tag === 'profile.lookups')
    expect(saves).toHaveLength(2)
    for (const save of saves) {
      expect(save._tag).toBe('profile.lookups')
      if (save._tag !== 'profile.lookups') continue
      expect(save.words).toEqual([{ jp: '駅', reading: 'えき', en: 'station' }])
    }
  })

  test('the help settings are per viewer', () => {
    const t = reading()
    t.act(A, { _tag: 'read.furi', furi: 'above' })
    t.act(A, { _tag: 'read.grammar', on: false })
    expect(t.state.read.prefs.find((p) => p.token === 'u1')?.prefs).toMatchObject({
      furi: 'above',
      grammar: false,
    })
    // Sari did not change hers.
    expect(t.state.read.prefs.find((p) => p.token === 'u2')).toBeUndefined()
    t.act(B, { _tag: 'read.en', on: true })
    expect(t.state.read.prefs.find((p) => p.token === 'u1')?.prefs.en).toBe(false)
    expect(t.state.read.prefs.find((p) => p.token === 'u2')?.prefs.en).toBe(true)
  })

  test('a failed annotation returns to the lobby with the message', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'read.join' })
    t.act(A, { _tag: 'read.start', text: '駅で待つ。' })
    t.fail(must(t.pending('reading.annotate')[0]).id, 'boom')
    expect(t.state.read.phase).toBe('lobby')
    expect(t.state.read.error).toContain('annotated')
    expect(t.state.read.readers).toHaveLength(1)
  })

  test('an annotation that changes the sentence is refused', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'read.join' })
    t.act(A, { _tag: 'read.start', text: '駅で待つ。' })
    t.done(must(t.pending('reading.annotate')[0]).id, 'reading.annotate', [
      ann([kanji('駅', 'えき', 'station'), W('で'), kanji('待', 'ま', ''), W('つ'), W('？')]),
    ])
    expect(t.state.read.phase).toBe('lobby')
    expect(t.state.read.error).toContain('annotated')
  })

  test('pasting text while a story runs is refused, and the reading waits for the table', () => {
    const t = newTable()
    t.connect(A)
    t.connect(B)
    t.act(A, { _tag: 'story.join' })
    t.act(B, { _tag: 'story.join' })
    t.act(A, { _tag: 'story.ready' })
    t.act(B, { _tag: 'story.ready' })
    expect(t.state.story.phase).toBe('generating')
    t.act(A, { _tag: 'read.join' })
    expect(t.state.read.readers).toHaveLength(0)
    expect(t.state.read.error).toContain('story')
  })

  test('a reader who disconnects is dropped after the grace, and the table frees when nobody reads', () => {
    const t = reading()
    t.act(A, { _tag: 'read.leave' })
    t.act(B, { _tag: 'read.leave' })
    expect(t.state.read.phase).toBe('lobby')
    expect(t.state.read.readers).toHaveLength(0)
    // A reader who loses connection during a reading keeps the turn until the grace, then the reading ends when all are gone.
    const t2 = reading()
    t2.disconnect(A)
    t2.disconnect(B)
    expect(t2.state.deadlines.filter((d) => d.kind === 'reading-drop').length).toBeGreaterThan(0)
    t2.wake(t2.now + GRACE_MS)
    expect(t2.state.read.phase).toBe('lobby')
  })

  test('the text is cut at 2,000 characters and 60 sentences', () => {
    const t = newTable()
    t.connect(A)
    t.act(A, { _tag: 'read.join' })
    const long = 'あ'.repeat(2100) + '。'
    t.act(A, { _tag: 'read.start', text: long })
    expect(t.state.read.source.length).toBeLessThanOrEqual(2000)
    const many = Array.from({ length: 70 }, (_, i) => `文${i}。`).join('')
    const t2 = newTable()
    t2.connect(A)
    t2.act(A, { _tag: 'read.join' })
    t2.act(A, { _tag: 'read.start', text: many })
    expect(t2.state.read.sentences).toHaveLength(60)
  })

  test('a reader who leaves mid-reading passes their turns on', () => {
    const t = reading()
    t.act(A, { _tag: 'read.leave' })
    expect(must(t.state.read.readers[0]).left).toBe(true)
    // The current sentence's reader is now Sari, who can finish it.
    t.act(B, { _tag: 'read.done' })
    expect(t.state.read.current).toBe(1)
  })
})

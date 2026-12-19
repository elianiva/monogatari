import { Schema } from 'effect'
import type { GrammarTab, ReadingSentence, ReadWordView, Seg } from '@monogatari/rpc/table'
import { LEVELS } from '@monogatari/rpc/content'
import { JLPT, chunkText, isHan } from './model.ts'

/** The longest text a group can paste, in characters. */
export const MAX_READ_CHARS = 2000
export const MAX_READ_SENTENCES = 60
/** Sentences per annotation request. */
export const READ_BATCH = 5

/** `sentence * 1000 + word` numbers a word across the text. */
export const wordId = (sent: number, word: number): number => sent * 1000 + word
export const wordSent = (id: number): number => Math.floor(id / 1000)
export const wordPos = (id: number): number => id % 1000

/**
 * Cuts a text after 。！？!? and line breaks, keeping closing brackets with
 * their sentence.
 */
export const splitSentences = (text: string): Array<string> => {
  const out: Array<string> = []
  let buf = ''
  const flush = () => {
    const s = buf.trim()
    if (s !== '') out.push(s)
    buf = ''
  }
  const rs = Array.from(text)
  const closers = '」』）)】〉》"\''
  for (let i = 0; i < rs.length; i++) {
    const c = rs[i] ?? ''
    if (c === '\n' || c === '\r') {
      flush()
      continue
    }
    buf += c
    if ('。！？!?'.includes(c)) {
      while (i + 1 < rs.length && closers.includes(rs[i + 1] ?? '')) {
        i++
        buf += rs[i] ?? ''
      }
      flush()
    }
  }
  flush()
  return out
}

/** Removes all whitespace, so an annotation can be compared with the sentence it came from. */
export const squash = (s: string): string => s.replace(/\s+/gu, '')

export const wordText = (w: { segs: ReadonlyArray<Seg> }): string => chunkText(w.segs)

/** The word in kana: its furigana where it has one, its text otherwise. */
export const wordReading = (w: { segs: ReadonlyArray<Seg> }): string =>
  w.segs.map((s) => (s.reading && s.reading !== '' ? s.reading : s.text)).join('')

export const wordHasKanji = (w: { segs: ReadonlyArray<Seg> }): boolean =>
  w.segs.some((s) => (s.reading ?? '') !== '')

/** A word is lookable when it has something to show: a reading or a meaning. */
export const lookable = (w: { segs: ReadonlyArray<Seg>; gloss: string }): boolean =>
  wordHasKanji(w) || w.gloss !== ''

/**
 * Checks one annotation batch against the sentences it was written for and
 * returns the cleaned sentences, or the first problem. A model that drops or
 * changes a character, leaves kanji without a reading, or names a level other
 * than N5 to N1 is refused. Grammar points past the last word are dropped.
 */
export const checkAnnotation = (
  annotations: ReadonlyArray<ReadingSentence | null | undefined>,
  raw: ReadonlyArray<string>,
): { ok: true; value: Array<ReadingSentence> } | { ok: false; error: string } => {
  if (annotations.length !== raw.length) {
    return {
      ok: false,
      error: `${annotations.length} sentences, but the text has ${raw.length}. Return one entry per numbered sentence`,
    }
  }
  const out: Array<ReadingSentence> = []
  for (let i = 0; i < annotations.length; i++) {
    const s = annotations[i]
    if (s === null || s === undefined || s.words.length === 0) {
      return { ok: false, error: `sentence ${i} has no words` }
    }
    let joined = ''
    const words: Array<ReadingSentence['words'][number]> = []
    for (const w of s.words) {
      joined += wordText(w)
      const segs: Array<Seg> = []
      for (const sg of w.segs) {
        const reading = sg.reading ?? ''
        if (reading === '' && Array.from(sg.text).some((ch) => isHan(ch))) {
          return { ok: false, error: `sentence ${i}: ${sg.text} has kanji without a reading` }
        }
        segs.push(reading === '' ? { text: sg.text } : { text: sg.text, reading })
      }
      if (
        w.level !== '' &&
        !JLPT.some((l) => l === w.level) &&
        !LEVELS.some((l) => l === w.level)
      ) {
        return { ok: false, error: `sentence ${i}: level ${w.level} is not N5 to N1` }
      }
      words.push({ segs, gloss: w.gloss, level: w.level })
    }
    const want = squash(raw[i] ?? '')
    if (squash(joined) !== want) {
      return {
        ok: false,
        error: `sentence ${i}: the words give ${squash(joined)}, but the sentence is ${want}. Keep every character`,
      }
    }
    const grammar = s.grammar.filter(
      (g) => g.pattern !== '' && g.from >= 0 && g.to >= g.from && g.to < words.length,
    )
    out.push({ words, en: s.en, grammar })
  }
  return { ok: true, value: out }
}

/** Decodes a raw annotation result for a batch. The host sends plain data; this checks the shape. */
export const AnnotationResult = Schema.Array(
  Schema.Struct({
    words: Schema.Array(
      Schema.Struct({
        segs: Schema.Array(
          Schema.Struct({ text: Schema.String, reading: Schema.optionalKey(Schema.String) }),
        ),
        gloss: Schema.String,
        level: Schema.String,
      }),
    ),
    en: Schema.String,
    grammar: Schema.Array(
      Schema.Struct({
        pattern: Schema.String,
        level: Schema.String,
        meaning: Schema.String,
        note: Schema.String,
        from: Schema.Int,
        to: Schema.Int,
      }),
    ),
  }),
)

export type FuriSetting = 'all' | 'above' | 'off'

/** Whether a word's furigana shows for a viewer with this setting and JLPT level. */
export const showFuri = (
  w: { segs: ReadonlyArray<Seg>; level: string },
  furi: FuriSetting,
  myLevel: GrammarTab,
): boolean => {
  if (furi === 'off') return false
  if (furi === 'above') {
    const order = (level: string): number => JLPT.findIndex((l) => l === level)
    return w.level === '' || order(w.level) > order(myLevel)
  }
  return true
}

/** A word as one viewer sees it, with the tap state that belongs to them or to the table. */
export const wordView = (
  id: number,
  w: { segs: ReadonlyArray<Seg>; gloss: string; level: string },
  opts: {
    furi: FuriSetting
    myLevel: GrammarTab
    stuck: boolean
    lookedUp: boolean
    peek: boolean
  },
): ReadWordView => {
  const furigana = wordHasKanji(w) && showFuri(w, opts.furi, opts.myLevel)
  return {
    id,
    ...(furigana ? { furigana: [...w.segs] } : {}),
    text: wordText(w),
    gloss: w.gloss,
    level: w.level,
    stuck: opts.stuck,
    lookedUp: opts.lookedUp,
    peek: opts.peek,
    lookable: lookable(w),
  }
}

/** Splits a string like `A: ...\nB: ...` into paragraphs, for a briefing reading. Kept for parity with the Go renderer. */
export const readingLines = (s: string): Array<string> =>
  s
    .replace(/。/gu, '。\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')

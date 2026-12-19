import type { Exercise, GrammarPoint } from '@monogatari/rpc/content'
import { hasHan, isKana, parseNotation } from './notation.ts'

/**
 * The grammar checks: fill-in-the-blank choices and finish-the-sentence
 * writing. Pure functions, ported from internal/game/grammar.go on main.
 * The pool storage stays out of this package; the caller stores exercises.
 */

/** The blank the model writes in a choice sentence. */
export const BLANK = '＿＿'

const blankRun = /＿+/g
// A Japanese character on each side of spaces: not ASCII, as the Go rule ([^\x00-\x7f]) says.
const jaChar = '[^\\u0000-\\u007f]'
const jaGap = new RegExp(`(${jaChar})[ \\t]+(${jaChar})`, 'gu')

/** Removes spaces between two Japanese characters, which models add at lower levels. Spaces next to ASCII stay. */
export const joinJa = (s: string): string => {
  let out = s.replaceAll('　', ' ')
  // Repeat until no gap remains, as the Go loop does.
  let prev = ''
  while (prev !== out) {
    prev = out
    out = out.replace(jaGap, '$1$2')
  }
  return out
}

/** What kind of question a turn is: every third turn is open-ended. */
export const exKind = (turn: number): 'write' | 'choice' => (turn % 3 === 2 ? 'write' : 'choice')

/** Puts an option into the blank. */
export const fillBlank = (sentence: string, opt: string): string => sentence.replace(BLANK, opt)

/** Checks that every kanji in furigana notation has a reading, and every reading is kana. */
export const checkNotation = (s: string): string | null => {
  for (const sg of parseNotation(s)) {
    const r = sg.reading ?? ''
    if (hasHan(sg.text) && r === '') {
      return `${JSON.stringify(sg.text)} has kanji but no furigana. Write it like 学校[がっこう]`
    }
    if (r !== '' && !isKana(r)) {
      return `furigana ${JSON.stringify(r)} must be hiragana or katakana only`
    }
  }
  return null
}

/** A stable id for an exercise, from its kind and its sentence or stem. SHA-1, as Go's exID. */
export const exerciseId = (kind: string, sentence: string, stem: string): string => {
  const sum = sha1Bytes(new TextEncoder().encode(`${kind}|${sentence}|${stem}`))
  return Array.from(sum.slice(0, 5), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Minimal synchronous SHA-1 for exercise ids, which are not a security use. */
const sha1Bytes = (data: Uint8Array): Uint8Array => {
  const ml = data.length * 8
  const withPad = new Uint8Array((((data.length + 8) >> 6) + 1) << 6)
  withPad.set(data)
  withPad[data.length] = 0x80
  const view = new DataView(withPad.buffer)
  view.setUint32(withPad.length - 4, ml >>> 0)
  view.setUint32(withPad.length - 8, Math.floor(ml / 0x100000000) >>> 0)
  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Uint32Array(80)
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 80; i++) {
      const x = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0)
      w[i] = ((x << 1) | (x >>> 31)) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    for (let i = 0; i < 80; i++) {
      let f = 0
      let k = 0
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + (w[i] ?? 0)) >>> 0
      e = d
      d = c
      c = ((b << 30) | (b >>> 2)) >>> 0
      b = a
      a = temp
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }
  const out = new Uint8Array(20)
  const ov = new DataView(out.buffer)
  ;[h0, h1, h2, h3, h4].forEach((h, i) => ov.setUint32(i * 4, h))
  return out
}

export type CheckedExercise =
  | { readonly ok: true; readonly exercise: Exercise }
  | { readonly ok: false; readonly error: string }

/**
 * Checks a fill-in-the-blank choice: normalizes the sentence to one blank,
 * trims the options, requires four distinct options with valid notation,
 * requires the answer in 0 to 3, and gives the exercise its id. The input is
 * the choice's fields; the result is the normalized Choice exercise.
 */
export const checkChoice = (e: {
  sentence: string
  options: ReadonlyArray<string>
  answer: number
  english: string
  explanation: string
  level?: string
}): CheckedExercise => {
  const sentence = joinJa(e.sentence.trim()).replace(blankRun, BLANK)
  if (sentence.split(BLANK).length - 1 !== 1) {
    return { ok: false, error: 'the sentence needs exactly one blank, written ＿＿' }
  }
  if (e.options.length !== 4) return { ok: false, error: 'exactly 4 options are needed' }
  const seen = new Set<string>()
  const options: Array<string> = []
  for (const raw of e.options) {
    const o = raw.trim()
    if (o === '' || seen.has(o))
      return { ok: false, error: 'options must be non-empty and distinct' }
    const notation = checkNotation(o)
    if (notation !== null) return { ok: false, error: notation }
    seen.add(o)
    options.push(o)
  }
  if (e.answer < 0 || e.answer > 3) return { ok: false, error: 'answer must be 0 to 3' }
  if (e.english.trim() === '' || e.explanation.trim() === '') {
    return { ok: false, error: 'english and explanation are required' }
  }
  const notation = checkNotation(sentence)
  if (notation !== null) return { ok: false, error: notation }
  return {
    ok: true,
    exercise: {
      _tag: 'Choice',
      id: exerciseId('choice', sentence, ''),
      sentence,
      options,
      answer: e.answer,
      english: e.english,
      explanation: e.explanation,
      level: e.level ?? '',
    },
  }
}

/** Checks a write exercise: trims and joins the Japanese fields, checks notation, and gives the id. */
export const checkWrite = (e: {
  stem: string
  task: string
  model: string
  english: string
  level?: string
}): CheckedExercise => {
  const stem = joinJa(e.stem).trim()
  const task = e.task.trim()
  const model = joinJa(e.model).trim()
  const english = e.english.trim()
  if (stem === '' || task === '' || model === '' || english === '') {
    return { ok: false, error: 'stem, task, model and english are required' }
  }
  const stemNotation = checkNotation(stem)
  if (stemNotation !== null) return { ok: false, error: stemNotation }
  const modelNotation = checkNotation(model)
  if (modelNotation !== null) return { ok: false, error: modelNotation }
  return {
    ok: true,
    exercise: {
      _tag: 'Write',
      id: exerciseId('write', '', stem),
      stem,
      task,
      model,
      english,
      level: e.level ?? '',
    },
  }
}

/** The cache key for one grammar point at one vocabulary level. */
export const poolID = (g: GrammarPoint, level: string): string => `${g.id}@${level}`

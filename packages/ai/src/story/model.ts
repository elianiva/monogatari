import type { LineData, Plan, Seg } from '@monogatari/rpc/content'
import { chunkText, hasHan, isKana } from './notation.ts'

/**
 * The pure rules the prompts and the checks need: furigana notation parsing,
 * chunk checks, level labels, and the plan checks. Ported from
 * internal/game/model.go on main.
 */

/** The number of lines a game has for the given player count. */
export const nLinesFor = (players: number): number => {
  const rounds = Math.floor((8 + players - 1) / players)
  return players * rounds
}

const POSITIONS = ['lower', 'middle', 'upper'] as const
export type Pos = (typeof POSITIONS)[number]

/** The five JLPT levels, lowest first. */
const JLPT: ReadonlyArray<string> = ['N5', 'N4', 'N3', 'N2', 'N1']

/** Splits a level index, 0 to 14, into its JLPT level and position. */
export const splitLv = (lv: number): readonly [string, Pos] => {
  const v = Math.max(0, Math.min(14, lv))
  return [JLPT[Math.floor(v / 3)] ?? 'N5', POSITIONS[v % 3] ?? 'lower']
}

/** The level index for a JLPT level and position. Unknown values fall back as Go does. */
export const lvIndex = (level: string, pos: string): number => {
  let li = 0
  let pi = 1
  JLPT.forEach((l, i) => {
    if (l === level) li = i
  })
  POSITIONS.forEach((p, i) => {
    if (p === pos) pi = i
  })
  return li * 3 + pi
}

/** What a JLPT level means, for the prompts. */
export const levelDesc: Readonly<Record<string, string>> = {
  N5: 'beginner: hiragana, katakana, about 100 kanji, basic particles, です/ます',
  N4: 'basic: て-form, たい, から, ている, simple conditionals',
  N3: 'intermediate: ので, たら, passive and causative, common compound verbs',
  N2: 'upper-intermediate: ように, ばかり, ても, formal expressions',
  N1: 'advanced: nuanced, literary and idiomatic expressions',
}

/** The chunk count a line at a JLPT level should have. */
export const chunkRange: Readonly<Record<string, readonly [number, number]>> = {
  N5: [3, 5],
  N4: [4, 6],
  N3: [5, 8],
  N2: [6, 9],
  N1: [6, 10],
}

/** The label of a position: lower, middle, upper. */
export const posLabel = (p: string): string =>
  ({ lower: 'Low', middle: 'Mid', upper: 'High' })[p] ?? ''

/** The label of a level index, such as "Low N5". */
export const lvLabel = (i: number): string => {
  const [l, p] = splitLv(i)
  return `${posLabel(p)} ${l}`
}

/** All 15 level labels, from "Low N5" to "High N1". */
export const levels = (): ReadonlyArray<string> => Array.from({ length: 15 }, (_, i) => lvLabel(i))

/**
 * Finds a level step by its label. A bare JLPT level such as "N4" is its
 * middle step, and "Beginner" is the first step. Anything else is -1.
 */
export const levelIndex = (label: string): number => {
  if (label === 'Beginner') return 0
  const i = levels().indexOf(label)
  if (i >= 0) return i
  const j = JLPT.indexOf(label)
  if (j >= 0) return j * 3 + 1
  return -1
}

const MOODS = new Set(['calm', 'happy', 'excited', 'sad', 'tense', 'mysterious'])

export type CheckedPlan =
  | { readonly ok: true; readonly plan: Plan }
  | { readonly ok: false; readonly error: string }

/**
 * Checks a plan for the given player count and line count, and normalizes it:
 * cuts the lists to size, numbers the players and lines, and fills in a
 * default emoji and mood. Returns the error message when it is not usable.
 */
export const checkPlan = (p: Plan, n: number, nLines: number): CheckedPlan => {
  if (p.scenario.title.trim() === '') return { ok: false, error: 'scenario.title is empty' }
  if (p.characters.length < n)
    return { ok: false, error: `need ${n} characters, got ${p.characters.length}` }
  if (p.briefings.length < n)
    return { ok: false, error: `need ${n} briefings, got ${p.briefings.length}` }
  if (p.linePlan.length < nLines) {
    return { ok: false, error: `need ${nLines} line_plan entries, got ${p.linePlan.length}` }
  }
  const characters = p.characters.slice(0, n)
  const briefings = p.briefings.slice(0, n)
  const linePlan = p.linePlan.slice(0, nLines)
  for (let i = 0; i < characters.length; i++) {
    const c = characters[i]
    if (c === undefined) continue
    if (c.name.trim() === '') return { ok: false, error: `character ${i} has no name` }
    characters[i] = { ...c, player: i, emoji: c.emoji === '' ? '🙂' : c.emoji }
  }
  for (let i = 0; i < briefings.length; i++) {
    const b = briefings[i]
    if (b === undefined) continue
    if (b.reading.trim() === '') return { ok: false, error: `briefing ${i} has no reading` }
    briefings[i] = { ...b, player: i }
  }
  for (let i = 0; i < linePlan.length; i++) {
    const lp = linePlan[i]
    if (lp === undefined) continue
    if (lp.beat.trim() === '') return { ok: false, error: `line_plan ${i} has no beat` }
    linePlan[i] = { ...lp, index: i, player: i % n, mood: MOODS.has(lp.mood) ? lp.mood : 'calm' }
  }
  return { ok: true, plan: { ...p, characters, briefings, linePlan } }
}

/** True when `o` is a permutation of 0 to n-1. */
export const isPerm = (o: ReadonlyArray<number>, n: number): boolean => {
  if (o.length !== n) return false
  const seen = Array.from<boolean>({ length: n }).fill(false)
  for (const x of o) {
    if (x < 0 || x >= n || seen[x] === true) return false
    seen[x] = true
  }
  return true
}

export const identity = (n: number): Array<number> => Array.from({ length: n }, (_, i) => i)

/** Joins a line's chunks in the given order. */
export const sentence = (d: Pick<LineData, 'chunks'>, order: ReadonlyArray<number>): string =>
  order.map((i) => chunkText(d.chunks[i] ?? [])).join('')

const endsWithPunctuation = (text: string): boolean => {
  const t = text.trim()
  if (t.endsWith('。')) return true
  const tail = t.slice(Math.max(0, t.length - 3))
  return tail.includes('！') || tail.includes('？')
}

export type CheckedLine =
  | { readonly ok: true; readonly line: LineData }
  | { readonly ok: false; readonly error: string }

/**
 * Checks a line's structure and normalizes it: drops furigana on kana, ends
 * the sentence with punctuation, and keeps the original order plus the
 * accepted orders that are permutations and leave the last chunk last.
 */
export const checkLine = (d: LineData): CheckedLine => {
  const n = d.chunks.length
  if (n < 3 || n > 11) return { ok: false, error: `chunks must have 3 to 11 entries, got ${n}` }
  const chunks: Array<Array<Seg>> = d.chunks.map((c) => c.map((sg) => ({ ...sg })))
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i] ?? []
    if (chunkText(c).trim() === '') return { ok: false, error: `chunk ${i} is empty` }
    for (let j = 0; j < c.length; j++) {
      const sg = c[j]
      if (sg === undefined) continue
      const han = hasHan(sg.text)
      const r = sg.reading ?? ''
      if (han && r === '') {
        return {
          ok: false,
          error: `chunk ${i}: ${JSON.stringify(sg.text)} has kanji but no furigana (r)`,
        }
      }
      if (r !== '' && !isKana(r)) {
        return {
          ok: false,
          error: `chunk ${i}: furigana ${JSON.stringify(r)} must be hiragana or katakana only`,
        }
      }
      if (r !== '' && !han) {
        const { reading: _drop, ...rest } = sg
        c[j] = rest
      }
    }
  }
  // The sentence must end with punctuation, and must be a single sentence.
  const lastIndex = chunks.length - 1
  const last = chunks[lastIndex] ?? []
  if (!endsWithPunctuation(chunkText(last))) {
    chunks[lastIndex] = [...last, { text: '。' }]
  }
  const withPunct = { chunks, acceptedOrders: d.acceptedOrders, english: d.english, quiz: d.quiz }
  const body = sentence(withPunct, identity(n)).replace(/[。！？]+$/u, '')
  if (/[。！？]/u.test(body)) {
    return { ok: false, error: 'the line has more than one sentence. Write exactly one sentence' }
  }
  const orders: Array<Array<number>> = [identity(n)]
  for (const o of d.acceptedOrders) {
    // Japanese is predicate-final: an order that moves the last chunk is dropped.
    if (!isPerm(o, n) || o[n - 1] !== n - 1 || orders.length >= 8) continue
    if (!orders.some((x) => x.length === o.length && x.every((v, k) => v === o[k]))) {
      orders.push([...o])
    }
  }
  if (d.english.trim() === '') return { ok: false, error: 'english is empty' }
  const q = d.quiz
  if (q.question.trim() === '' || q.options.length !== 4) {
    return { ok: false, error: 'quiz needs a question and exactly 4 options' }
  }
  if (q.explanation.trim() === '') return { ok: false, error: 'quiz explanation is empty' }
  const seen = new Set<string>()
  for (const raw of q.options) {
    const o = raw.trim()
    if (o === '' || seen.has(o)) {
      return { ok: false, error: 'quiz options must be non-empty and distinct' }
    }
    seen.add(o)
  }
  if (q.answer < 0 || q.answer > 3) return { ok: false, error: 'quiz answer must be 0 to 3' }
  return { ok: true, line: { chunks, acceptedOrders: orders, english: d.english, quiz: q } }
}

/**
 * Runs the structural checks and requires the chunk count to fit the
 * player's level, so one line stays one short sentence.
 */
export const lineErr = (d: LineData, level: string): CheckedLine => {
  const checked = checkLine(d)
  if (!checked.ok) return checked
  const rng = chunkRange[level] ?? [3, 11]
  const n = checked.line.chunks.length
  if (n > rng[1] + 1 || n < rng[0] - 1) {
    return {
      ok: false,
      error: `${n} chunks, but a JLPT ${level} line needs ${rng[0]} to ${rng[1]}. Write one short sentence`,
    }
  }
  return checked
}

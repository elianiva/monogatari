import type { GrammarTab, Level, LineData, Plan, Seg, TileView } from '@monogatari/rpc/table'

/** The 15 level steps, from `Low N5` to `High N1`, lowest first. */
export const JLPT: ReadonlyArray<GrammarTab> = ['N5', 'N4', 'N3', 'N2', 'N1']
export const POSITIONS = ['lower', 'middle', 'upper'] as const
export type Position = (typeof POSITIONS)[number]

const POS_LABEL: Record<Position, 'Low' | 'Mid' | 'High'> = {
  lower: 'Low',
  middle: 'Mid',
  upper: 'High',
}

/** A level step as its JLPT level and position within it. */
export const splitLevel = (step: number): { level: GrammarTab; pos: Position } => {
  const n = Math.max(0, Math.min(14, Math.trunc(step)))
  return {
    level: JLPT[Math.floor(n / 3)] ?? 'N5',
    pos: POSITIONS[n % 3] ?? 'lower',
  }
}

/** The level step of a JLPT level and position, such as `Mid N4` -> 4. */
export const levelIndexFromSlot = (level: GrammarTab, pos: Position): number =>
  JLPT.indexOf(level) * 3 + POSITIONS.indexOf(pos)

export const levelLabel = (step: number): Level => {
  const { level, pos } = splitLevel(step)
  return `${POS_LABEL[pos]} ${level}`
}

/**
 * Finds a level step by its label. A bare JLPT level such as `N4` is its middle
 * step, `Beginner` is the first step, and anything else is -1.
 */
export const levelIndex = (label: string): number => {
  if (label === 'Beginner') return 0
  for (let i = 0; i < 15; i++) {
    if (levelLabel(i) === label) return i
  }
  const j = JLPT.findIndex((l) => l === label)
  return j >= 0 ? j * 3 + 1 : -1
}

/** The JLPT level of a level label, such as `N4` for `Mid N4` or `N4`. N5 when unknown. */
export const jlptOf = (label: string): GrammarTab => {
  const step = levelIndex(label)
  if (step >= 0) return splitLevel(step).level
  const bare = JLPT.find((l) => label === l)
  return bare ?? 'N5'
}

/** What each JLPT level knows, for the prompts that write a story. */
export const LEVEL_DESC: Record<GrammarTab, string> = {
  N5: 'beginner: hiragana, katakana, about 100 kanji, basic particles, です/ます',
  N4: 'basic: て-form, たい, から, ている, simple conditionals',
  N3: 'intermediate: ので, たら, passive and causative, common compound verbs',
  N2: 'upper-intermediate: ように, ばかり, ても, formal expressions',
  N1: 'advanced: nuanced, literary and idiomatic expressions',
}

/** How many word blocks a line at each level may have. */
export const CHUNK_RANGE: Record<GrammarTab, readonly [number, number]> = {
  N5: [3, 5],
  N4: [4, 6],
  N3: [5, 8],
  N2: [6, 9],
  N1: [6, 10],
}

/** How many lines a game with this many players has, so each player gets 8 or more. */
export const linesFor = (players: number): number => {
  const rounds = Math.ceil(8 / Math.max(1, players))
  return players * rounds
}

export const isHan = (ch: string): boolean => /[\p{Script=Han}々]/u.test(ch)

export const isKana = (s: string): boolean =>
  s !== '' && /^[\p{Script=Hiragana}\p{Script=Katakana}ー・]+$/u.test(s)

const openBracket = (c: string): boolean => c === '[' || c === '［'
const closeBracket = (c: string): boolean => c === ']' || c === '］'

/**
 * Turns `駅[えき]で` into segments with furigana on the kanji. A reading after
 * kana, such as a katakana name, is dropped: only kanji get furigana.
 */
export const parseNotation = (s: string): Array<Seg> => {
  const rs = Array.from(s)
  const out: Array<Seg> = []
  let buf: Array<string> = []
  const flush = () => {
    if (buf.length > 0) {
      out.push({ text: buf.join('') })
      buf = []
    }
  }
  let i = 0
  while (i < rs.length) {
    const c = rs[i] ?? ''
    if (isHan(c)) {
      let j = i
      while (j < rs.length && isHan(rs[j] ?? '')) j++
      if (j < rs.length && openBracket(rs[j] ?? '')) {
        let k = j + 1
        while (k < rs.length && !closeBracket(rs[k] ?? '')) k++
        if (k < rs.length) {
          flush()
          out.push({ text: rs.slice(i, j).join(''), reading: rs.slice(j + 1, k).join('') })
          i = k + 1
          continue
        }
      }
      buf.push(...rs.slice(i, j))
      i = j
      continue
    }
    const prev = buf.at(-1)
    if (openBracket(c) && prev !== undefined && isKana(prev)) {
      let k = i + 1
      while (k < rs.length && !closeBracket(rs[k] ?? '')) k++
      if (k < rs.length) {
        i = k + 1
        continue
      }
    }
    buf.push(c)
    i++
  }
  flush()
  return out
}

export const segsText = (segs: ReadonlyArray<Seg>): string => segs.map((s) => s.text).join('')

export const chunkText = (chunk: ReadonlyArray<Seg>): string => segsText(chunk)

/** Joins a line's chunks in the given order. */
export const sentenceOf = (data: LineData, order: ReadonlyArray<number>): string =>
  order.map((i) => chunkText(data.chunks[i] ?? [])).join('')

export const identity = (n: number): Array<number> => Array.from({ length: n }, (_, i) => i)

export const sameOrder = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

export const acceptedOrder = (data: LineData, order: ReadonlyArray<number>): boolean =>
  data.acceptedOrders.some((a) => sameOrder(a, order))

const isPermutation = (o: ReadonlyArray<number>, n: number): boolean => {
  if (o.length !== n) return false
  const seen = new Set<number>()
  for (const x of o) {
    if (!Number.isInteger(x) || x < 0 || x >= n || seen.has(x)) return false
    seen.add(x)
  }
  return true
}

export const MOODS = ['calm', 'happy', 'excited', 'sad', 'tense', 'mysterious'] as const

const moodOr = (mood: string): string => (MOODS.some((m) => m === mood) ? mood : 'calm')

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

/** Runs a check that reports its first problem. A refusal carries the reason, as the Go checks did. */
const checking = <T>(body: (fail: (message: string) => never) => T): Checked<T> => {
  let problem = ''
  const fail = (message: string): never => {
    problem = message
    throw problem
  }
  try {
    return { ok: true, value: body(fail) }
  } catch (thrown) {
    if (typeof thrown === 'string') return { ok: false, error: problem }
    return { ok: false, error: 'the value does not have the expected shape' }
  }
}

/**
 * Checks a plan the model wrote for n players and nLines turns. Trims it to
 * size, numbers the players and the turns, and fills a missing emoji or mood.
 */
export const checkPlan = (plan: Plan, players: number, nLines: number): Checked<Plan> =>
  checking((fail) => {
    if (plan.scenario.title.trim() === '') fail('scenario.title is empty')
    if (plan.characters.length < players)
      fail(`need ${players} characters, got ${plan.characters.length}`)
    if (plan.briefings.length < players)
      fail(`need ${players} briefings, got ${plan.briefings.length}`)
    if (plan.linePlan.length < nLines)
      fail(`need ${nLines} line_plan entries, got ${plan.linePlan.length}`)
    const characters = plan.characters.slice(0, players).map((c, i) => {
      if (c.name.trim() === '') fail(`character ${i} has no name`)
      return { ...c, player: i, emoji: c.emoji === '' ? '🙂' : c.emoji }
    })
    const briefings = plan.briefings.slice(0, players).map((b, i) => {
      if (b.reading.trim() === '') fail(`briefing ${i} has no reading`)
      return { ...b, player: i }
    })
    const linePlan = plan.linePlan.slice(0, nLines).map((lp, i) => {
      if (lp.beat.trim() === '') fail(`line_plan ${i} has no beat`)
      const mood = moodOr(lp.mood)
      return { ...lp, index: i, player: i % players, mood }
    })
    return { scenario: plan.scenario, characters, briefings, linePlan }
  })

const cleanChunk =
  (fail: (message: string) => never) =>
  (c: ReadonlyArray<Seg>, i: number): Array<Seg> => {
    if (chunkText(c).trim() === '') fail(`chunk ${i} is empty`)
    return c.map((sg) => cleanSeg(sg, i, fail))
  }

const cleanSeg = (sg: Seg, chunk: number, fail: (message: string) => never): Seg => {
  const han = Array.from(sg.text).some(isHan)
  const reading = sg.reading ?? ''
  if (han && reading === '') fail(`chunk ${chunk}: ${sg.text} has kanji but no furigana (r)`)
  if (reading !== '' && !isKana(reading)) {
    fail(`chunk ${chunk}: furigana ${reading} must be hiragana or katakana only`)
  }
  // A reading on kana is noise the view never shows; drop it so the data matches.
  return han && reading !== '' ? { text: sg.text, reading } : { text: sg.text }
}

/**
 * Checks a line the model wrote: 3 to 11 non-empty chunks, furigana on every
 * kanji, one sentence ending in punctuation, accepted orders that keep the
 * predicate final, and a quiz with four distinct options and one right answer.
 * Returns the cleaned line.
 */
export const checkLine = (data: LineData): Checked<LineData> =>
  checking((fail) => {
    const n = data.chunks.length
    if (n < 3 || n > 11) fail(`chunks must have 3 to 11 entries, got ${n}`)
    const chunks = data.chunks.map(cleanChunk(fail))
    const last = [...(chunks[n - 1] ?? [])]
    const lastText = chunkText(last)
    const tail = Array.from(lastText).slice(-3).join('')
    if (!lastText.trim().endsWith('。') && !/[！？]/u.test(tail)) last.push({ text: '。' })
    chunks[n - 1] = last
    const body = sentenceOf({ ...data, chunks }, identity(n)).replace(/[。！？]+$/u, '')
    if (/[。！？]/u.test(body))
      fail('the line has more than one sentence. Write exactly one sentence')
    const id = identity(n)
    const orders: Array<Array<number>> = [id]
    for (const o of data.acceptedOrders) {
      // Japanese is predicate-final: an order that moves the last chunk is dropped.
      if (!isPermutation(o, n) || o[n - 1] !== n - 1 || orders.length >= 8) continue
      if (!orders.some((x) => sameOrder(x, o))) orders.push([...o])
    }
    const english = data.english
    if (english.trim() === '') fail('english is empty')
    const q = data.quiz
    if (q.question.trim() === '' || q.options.length !== 4)
      fail('quiz needs a question and exactly 4 options')
    if (q.explanation.trim() === '') fail('quiz explanation is empty')
    const seen = new Set<string>()
    const options = q.options.map((raw) => {
      const o = raw.trim()
      if (o === '' || seen.has(o)) fail('quiz options must be non-empty and distinct')
      seen.add(o)
      return o
    })
    if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3)
      fail('quiz answer must be 0 to 3')
    return {
      chunks,
      acceptedOrders: orders,
      english,
      quiz: { question: q.question, options, answer: q.answer, explanation: q.explanation },
    }
  })

/** A line's chunk count must fit its vocabulary level's range. */
export const checkLineLevel = (data: LineData, level: GrammarTab): Checked<null> =>
  checking((fail) => {
    const [min, max] = CHUNK_RANGE[level]
    if (data.chunks.length < min || data.chunks.length > max) {
      fail(`a line at ${level} needs ${min} to ${max} chunks, got ${data.chunks.length}`)
    }
    return null
  })

/** Word blocks for the stage: with furigana unless the viewer hid it. */
export const tilesOf = (
  chunks: ReadonlyArray<ReadonlyArray<Seg>>,
  hideFuri: boolean,
): Array<TileView> =>
  chunks.map((segs, index) => ({
    index,
    segs: hideFuri ? hideFurigana(segs) : [...segs],
  }))

export const hideFurigana = (segs: ReadonlyArray<Seg>): Array<Seg> =>
  segs.map((s) => ({ text: s.text }))

export const isGrammarTab = (value: string): value is GrammarTab => JLPT.some((l) => l === value)

export const isJlpt = (value: string): value is GrammarTab => isGrammarTab(value)

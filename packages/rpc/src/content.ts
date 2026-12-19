import { Schema } from 'effect'

/**
 * What the AI writes and the table shows: stories, grammar exercises, reading
 * annotations, and verdicts. `packages/ai` produces these, `packages/table`
 * keeps them in the table state, and the browser renders them. The Go structs in
 * `internal/game` on `main` are the reference; field names here are camelCase.
 */

/** The 15 levels a student can have, from Low N5 to High N1, lowest first. */
export const LEVELS = [
  'Low N5',
  'Mid N5',
  'High N5',
  'Low N4',
  'Mid N4',
  'High N4',
  'Low N3',
  'Mid N3',
  'High N3',
  'Low N2',
  'Mid N2',
  'High N2',
  'Low N1',
  'Mid N1',
  'High N1',
] as const
export const Level = Schema.Literals(LEVELS)
export type Level = typeof Level.Type

/** A JLPT level, used for words and grammar points. */
export const Jlpt = Schema.Literals(['N5', 'N4', 'N3', 'N2', 'N1'])
export type Jlpt = typeof Jlpt.Type

/** A run of text. `reading` is the furigana when the text is kanji. */
export const Seg = Schema.Struct({
  text: Schema.String,
  reading: Schema.optionalKey(Schema.String),
})
export type Seg = typeof Seg.Type

export const Character = Schema.Struct({
  /** The player who speaks as this character, from 0. */
  player: Schema.Int,
  name: Schema.String,
  emoji: Schema.String,
  personality: Schema.String,
  speechStyle: Schema.String,
})
export type Character = typeof Character.Type

export const Word = Schema.Struct({
  jp: Schema.String,
  reading: Schema.String,
  en: Schema.String,
})
export type Word = typeof Word.Type

/** What one player reads before the story starts. */
export const Briefing = Schema.Struct({
  player: Schema.Int,
  reading: Schema.String,
  readingEn: Schema.String,
  goal: Schema.String,
  teach: Schema.String,
  words: Schema.Array(Word),
})
export type Briefing = typeof Briefing.Type

export const LinePlan = Schema.Struct({
  index: Schema.Int,
  player: Schema.Int,
  beat: Schema.String,
  grammar: Schema.String,
  mood: Schema.String,
})
export type LinePlan = typeof LinePlan.Type

export const Scenario = Schema.Struct({
  title: Schema.String,
  setting: Schema.String,
  premise: Schema.String,
  mood: Schema.String,
})
export type Scenario = typeof Scenario.Type

/** The outline of a story: who is in it, what each player learns, and one beat per line. */
export const Plan = Schema.Struct({
  scenario: Scenario,
  characters: Schema.Array(Character),
  briefings: Schema.Array(Briefing),
  linePlan: Schema.Array(LinePlan),
})
export type Plan = typeof Plan.Type

export const Quiz = Schema.Struct({
  question: Schema.String,
  options: Schema.Array(Schema.String),
  /** The index of the right option. */
  answer: Schema.Int,
  explanation: Schema.String,
})
export type Quiz = typeof Quiz.Type

/** One written line of a story: its word blocks, the orders that count as right, and its quiz. */
export const LineData = Schema.Struct({
  chunks: Schema.Array(Schema.Array(Seg)),
  acceptedOrders: Schema.Array(Schema.Array(Schema.Int)),
  english: Schema.String,
  quiz: Quiz,
})
export type LineData = typeof LineData.Type

/** A grammar point from the N5 to N1 lists. */
export const GrammarPoint = Schema.Struct({
  /** Stable across releases, such as `n4-te-shimau`. */
  id: Schema.String,
  level: Jlpt,
  pattern: Schema.String,
  meaning: Schema.String,
  form: Schema.String,
})
export type GrammarPoint = typeof GrammarPoint.Type

/** A JLPT-style blank to fill: pick the option that completes `sentence`. */
export const ChoiceExercise = Schema.TaggedStruct('Choice', {
  id: Schema.String,
  sentence: Schema.String,
  options: Schema.Array(Schema.String),
  answer: Schema.Int,
  english: Schema.String,
  explanation: Schema.String,
  /** The vocabulary level it was written for. */
  level: Schema.String,
})

/** A sentence start to finish in writing with the grammar point. */
export const WriteExercise = Schema.TaggedStruct('Write', {
  id: Schema.String,
  stem: Schema.String,
  task: Schema.String,
  model: Schema.String,
  english: Schema.String,
  level: Schema.String,
})

export const Exercise = Schema.Union([ChoiceExercise, WriteExercise])
export type Exercise = typeof Exercise.Type

/** The verdict on a written grammar answer. */
export const Verdict = Schema.Struct({
  ok: Schema.Boolean,
  fixed: Schema.String,
  feedback: Schema.String,
  /** False when no model could check the answer. */
  checked: Schema.Boolean,
})
export type Verdict = typeof Verdict.Type

/** One thing to fix in a reading aloud. */
export const Tip = Schema.Struct({ part: Schema.String, note: Schema.String })
export type Tip = typeof Tip.Type

/** The pronunciation judge's verdict on one reading aloud. */
export const Pron = Schema.Struct({
  /** Out of 100. */
  score: Schema.Int,
  /** What the judge heard, in kana. */
  heard: Schema.String,
  summary: Schema.String,
  /** At most three. */
  tips: Schema.Array(Tip),
  /** False when no model heard the reading. */
  checked: Schema.Boolean,
})
export type Pron = typeof Pron.Type

/** An annotated word of a reading text. */
export const ReadingWord = Schema.Struct({
  segs: Schema.Array(Seg),
  gloss: Schema.String,
  /** The word's JLPT level, or an empty string for names and particles. */
  level: Schema.String,
})
export type ReadingWord = typeof ReadingWord.Type

/** A grammar point found in a reading sentence, over words `from` to `to`, inclusive. */
export const ReadingGrammar = Schema.Struct({
  pattern: Schema.String,
  level: Schema.String,
  meaning: Schema.String,
  note: Schema.String,
  from: Schema.Int,
  to: Schema.Int,
})
export type ReadingGrammar = typeof ReadingGrammar.Type

export const ReadingSentence = Schema.Struct({
  words: Schema.Array(ReadingWord),
  en: Schema.String,
  grammar: Schema.Array(ReadingGrammar),
})
export type ReadingSentence = typeof ReadingSentence.Type

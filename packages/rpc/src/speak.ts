import { Schema } from 'effect'

/**
 * Speaking drills: one student alone gets a prompt, speaks against a timer,
 * and a model grades the clips. The Go types in `internal/game/drill.go` on
 * `main` are the reference.
 */

/** The five kinds of drill. */
export const DRILL_KINDS = ['talk', 'pressure', 'quick', 'register', 'repro'] as const
export const DrillKindId = Schema.Literals(DRILL_KINDS)
export type DrillKindId = typeof DrillKindId.Type

export const DrillKind = Schema.Struct({
  id: DrillKindId,
  /** The Japanese name shown on the setup screen. */
  jp: Schema.String,
  name: Schema.String,
  /** The one line the setup shows for it. */
  rule: Schema.String,
})
export type DrillKind = typeof DrillKind.Type

/** One prompt. */
export const DrillItem = Schema.Struct({
  /** What the student sees. */
  prompt: Schema.String,
  /** The prompt in kana, when it is Japanese. */
  reading: Schema.String,
  /** The prompt in English, or the register to use. */
  hint: Schema.String,
  /** A good answer, shown after grading. */
  model: Schema.String,
})
export type DrillItem = typeof DrillItem.Type

/** One error the grader heard. */
export const DrillMistake = Schema.Struct({
  /** The clip number the grader reported, from 1. */
  item: Schema.Int,
  kind: Schema.String,
  said: Schema.String,
  fix: Schema.String,
  why: Schema.String,
})
export type DrillMistake = typeof DrillMistake.Type

/** What the grader heard for one clip. */
export const DrillAnswer = Schema.Struct({
  heard: Schema.String,
  better: Schema.String,
})
export type DrillAnswer = typeof DrillAnswer.Type

/** The verdict on a whole drill. */
export const DrillGrade = Schema.Struct({
  /** Out of 100. */
  score: Schema.Int,
  verdict: Schema.String,
  /** Each out of 10. */
  grammar: Schema.Int,
  vocabulary: Schema.Int,
  fluency: Schema.Int,
  pronunciation: Schema.Int,
  task: Schema.Int,
  /** One per clip, in order. */
  answers: Schema.Array(DrillAnswer),
  mistakes: Schema.Array(DrillMistake),
  /** One sentence: the one thing to drill next. */
  next: Schema.String,
})
export type DrillGrade = typeof DrillGrade.Type

import { Context, Effect, Result, Schema } from 'effect'
import { DrillGrade, type DrillItem, type DrillKind, type DrillKindId } from '@monogatari/rpc/speak'
import { GeminiError } from '../errors.ts'
import { type GeminiPart, Gemini, base64 } from '../speech/gemini.ts'
import { levelDesc, splitLv } from '../story/model.ts'
import { drillGradePrompt, drillPromptPrompt } from '../prompts/prompts.ts'

/**
 * Speaking drills: prompt generation and strict grading on Gemini 4 Hydrogen.
 * Ported from internal/game/drill.go on main. The drill state machine, timers,
 * and storage stay with the caller; this package makes the model calls.
 */

/** The five kinds of drill, with the one line the setup shows for each. */
export const DRILL_KINDS: ReadonlyArray<DrillKind> = [
  {
    id: 'talk',
    jp: 'スピーチ',
    name: 'Talk',
    rule: 'Talk about one topic until the time runs out.',
  },
  {
    id: 'pressure',
    jp: '4・3・2',
    name: 'Pressure set',
    rule: 'Say the same thing three times, with less time each round.',
  },
  {
    id: 'quick',
    jp: '瞬間作文',
    name: 'Quick response',
    rule: 'Say each English line in Japanese before the time runs out.',
  },
  {
    id: 'register',
    jp: '敬語',
    name: 'Register shift',
    rule: 'Say each casual sentence again in polite Japanese.',
  },
  {
    id: 'repro',
    jp: 'リプロダクション',
    name: 'Reproduction',
    rule: 'Listen to Sensei once, then say the same sentences from memory.',
  },
]

/** The talk lengths a student can pick, in seconds. */
export const DRILL_LENGTHS: ReadonlyArray<number> = [30, 60, 120]

/** The rounds of a pressure set: the 4/3/2 drill in seconds. */
export const PRESSURE_SECS: ReadonlyArray<number> = [90, 60, 40]

/** Prompts in a quick response or register shift drill. */
export const DRILL_CARDS = 6
/** Passages in a reproduction drill. */
export const REPRO_CARDS = 3

/** Looks up a drill kind by its id. */
export const drillKind = (id: string): DrillKind | undefined => DRILL_KINDS.find((k) => k.id === id)

/** The time for one card: less as the level rises. 12, 11, 9, 8, 6 from N5 to N1, plus 2 for register. */
export const cardSecs = (kind: string, level: number): number => {
  const s = 12 - Math.floor((Math.floor(level / 3) * 3) / 2)
  return kind === 'register' ? s + 2 : s
}

/** The time for each clip of a drill. */
export const drillSecs = (
  kind: DrillKindId,
  level: number,
  length: number,
  n: number,
): Array<number> => {
  switch (kind) {
    case 'talk':
      return [length]
    case 'pressure':
      return [...PRESSURE_SECS]
    case 'repro':
      return Array.from({ length: n }, () => cardSecs(kind, level))
    default:
      return Array.from({ length: n }, () => cardSecs(kind, level))
  }
}

/** The time to say a passage from memory: a learner speaks slower than Sensei, and needs a moment to start. */
export const reproSecs = (heard: number): number => Math.trunc(heard * 1.6 + 0.5) + 4

/** The length of a 16-bit WAV in seconds, from the byte rate in its header. */
export const wavSecs = (wav: Uint8Array): number => {
  if (wav.length <= 44) return 0
  const rate =
    ((wav[28] ?? 0) | ((wav[29] ?? 0) << 8) | ((wav[30] ?? 0) << 16) | ((wav[31] ?? 0) << 24)) >>> 0
  if (rate === 0) return 0
  return (wav.length - 44) / rate
}

/** The number of prompts a drill of this kind asks for. */
export const drillPromptCount = (kind: DrillKindId): number => {
  switch (kind) {
    case 'talk':
    case 'pressure':
      return 1
    case 'repro':
      return REPRO_CARDS
    default:
      return DRILL_CARDS
  }
}

const itemsSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      prompt: Schema.String,
      reading: Schema.String,
      hint: Schema.String,
      model: Schema.String,
    }),
  ),
})

const gradeSchema = Schema.Struct({
  score: Schema.Finite,
  verdict: Schema.String,
  grammar: Schema.Finite,
  vocabulary: Schema.Finite,
  fluency: Schema.Finite,
  pronunciation: Schema.Finite,
  task: Schema.Finite,
  answers: Schema.Array(Schema.Struct({ heard: Schema.String, better: Schema.String })),
  mistakes: Schema.Array(
    Schema.Struct({
      item: Schema.Int,
      kind: Schema.String,
      said: Schema.String,
      fix: Schema.String,
      why: Schema.String,
    }),
  ),
  next: Schema.String,
})

const errorMessage = (e: Schema.SchemaError): string => e.message
const decodeItems = (raw: unknown) =>
  Result.mapError(Schema.decodeUnknownResult(itemsSchema)(raw), errorMessage)
const decodeGrade = (raw: unknown) =>
  Result.mapError(Schema.decodeUnknownResult(gradeSchema)(raw), errorMessage)
/** The prompts the model wrote that are not blank. */
const spokenItems = <A extends { readonly prompt: string }>(items: ReadonlyArray<A>): Array<A> =>
  items.filter((it) => it.prompt.trim() !== '')

/** One recorded clip of a drill, as the grader needs it. */
export type DrillClip = {
  readonly wav: Uint8Array
  /** Seconds the clip's round allowed. */
  readonly secs: number
  /** Seconds of audio the learner spoke, as recorded. */
  readonly spoke: number
}

/** What the grader is told about the drill: the kind, the level, the prompts, and the clips. */
export type DrillRun = {
  readonly kind: DrillKindId
  /** 0 (Low N5) to 14 (High N1). */
  readonly level: number
  readonly items: ReadonlyArray<Pick<DrillItem, 'prompt' | 'hint'>>
  readonly clips: ReadonlyArray<DrillClip>
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

export class Drills extends Context.Service<
  Drills,
  {
    /** Makes new prompts for the chosen drill: one for talk and pressure, six for quick and register, three for repro. */
    readonly prompts: (
      key: string,
      kind: DrillKindId,
      level: number,
    ) => Effect.Effect<Array<DrillItem>, GeminiError>
    /** Grades a whole drill strictly: one answer per clip, scores clamped, mistakes pointing at 0-based clip indexes. */
    readonly grade: (key: string, run: DrillRun) => Effect.Effect<DrillGrade, GeminiError>
  }
>()('monogatari/ai/Drills') {
  static readonly layer = Effect.gen(function* () {
    const gemini = yield* Gemini

    const prompts: Drills['Service']['prompts'] = Effect.fn('Drills.prompts')(
      function* (key, kind, level) {
        const [lv, pos] = splitLv(level)
        const n = drillPromptCount(kind)
        const prompt = drillPromptPrompt({ kind, level: lv, pos, desc: levelDesc[lv] ?? '', n })
        if (typeof prompt !== 'string') return yield* new GeminiError({ message: prompt.message })
        const out = yield* gemini.ask(key, [{ text: prompt }], 'low', decodeItems, (o) => {
          const items = spokenItems(o.items)
          return items.length < n ? `got ${items.length} prompts, want ${n}` : null
        })
        return spokenItems(out.items).slice(0, n)
      },
    )

    const grade: Drills['Service']['grade'] = Effect.fn('Drills.grade')(function* (key, run) {
      const [lv, pos] = splitLv(run.level)
      const k = drillKind(run.kind)
      const clips = run.clips.map((clip, i) => {
        const item = run.items[Math.min(i, Math.max(run.items.length - 1, 0))] ?? {
          prompt: '',
          hint: '',
        }
        return {
          n: i + 1,
          item: { prompt: item.prompt, hint: item.hint },
          secs: clip.secs,
          spoke: String(Math.round(clip.spoke)),
          round: i + 1,
          repetition: run.kind === 'pressure',
        }
      })
      const prompt = drillGradePrompt({
        kind: run.kind,
        name: k?.name ?? '',
        rule: k?.rule ?? '',
        level: lv,
        pos,
        desc: levelDesc[lv] ?? '',
        clips,
      })
      if (typeof prompt !== 'string') return yield* new GeminiError({ message: prompt.message })
      const parts: Array<GeminiPart> = [{ text: prompt }]
      run.clips.forEach((clip, i) => {
        parts.push({ text: `Clip ${i + 1}:` })
        parts.push({ inlineData: { mimeType: 'audio/wav', data: base64(clip.wav) } })
      })
      const gr = yield* gemini.ask(key, parts, 'medium', decodeGrade, (g) =>
        g.verdict.trim() === '' || g.answers.length !== run.clips.length ? 'invalid grade' : null,
      )
      const score = clamp(Math.round(gr.score), 0, 100)
      const ten = (v: number): number => clamp(Math.round(v), 0, 10)
      const mistakes = gr.mistakes
        .filter((m) => m.fix !== '')
        .map((m) => ({ ...m, item: clamp(m.item - 1, 0, Math.max(run.clips.length - 1, 0)) }))
      return {
        score,
        verdict: gr.verdict,
        grammar: ten(gr.grammar),
        vocabulary: ten(gr.vocabulary),
        fluency: ten(gr.fluency),
        pronunciation: ten(gr.pronunciation),
        task: ten(gr.task),
        answers: gr.answers,
        mistakes,
        next: gr.next,
      }
    })

    return Drills.of({ prompts, grade })
  }).pipe(Effect.withSpan('Drills.layer'))
}

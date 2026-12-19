import { type Cause, Context, Effect, FiberSet, Queue, Result, Schema, Stream } from 'effect'
import { parseUnknown } from '../prompts/template.ts'
import type {
  Exercise,
  GrammarPoint,
  LineData,
  Plan,
  ReadingSentence,
  Seg,
  Verdict,
} from '@monogatari/rpc/content'
import { modelsFor, pickAdapter, type WriterSettings } from '../adapters.ts'
import { GenerateError } from '../errors.ts'
import { checkChoice, checkWrite, checkNotation } from './grammar.ts'
import { LanguageModel, describe } from '../language-model.ts'
import { checkPlan, chunkRange, identity, levelDesc, lineErr, sentence } from './model.ts'
import { mockAnnotation, mockExercises, mockLine, mockPlan, type MockPlayer } from './mock.ts'
import { chunkText, hasHan } from './notation.ts'
import {
  annotatePrompt,
  grammarCheckPrompt,
  grammarChoicePrompt,
  grammarJudgePrompt,
  grammarWritePrompt,
  judgePrompt,
  linePrompt,
  planPrompt,
  type PromptPlayer,
  type ScriptLine,
  scriptPrompt,
  type TLine,
} from '../prompts/prompts.ts'

/**
 * The story writer: plans, lines, reading annotations, and grammar exercises,
 * with the same prompts, retries, checks, and fallbacks as internal/game on
 * main. Every call takes the admin's keys and settings, so a change in
 * Settings applies to the next call. With no key the writer plays the offline
 * mock content, like the Go writer.
 */

export type WriterFailure = GenerateError

/** The players a plan is written for. */
export type PlayerInfo = PromptPlayer

const toMockPlayers = (ps: ReadonlyArray<PlayerInfo>): ReadonlyArray<MockPlayer> =>
  ps.map((p) => ({ index: p.index, level: p.level.slice(-2) }))

/** The JLPT level inside a level label such as "Low N5". */
const jlptOf = (level: string): string => level.slice(-2)

const errorText = (error: Schema.SchemaError): string => error.message

const decodeResult =
  <A>(schema: Schema.Decoder<A>) =>
  (raw: unknown): Result.Result<A, string> =>
    Result.mapError(Schema.decodeUnknownResult(schema)(raw), errorText)

// Each reply is decoded in the exact shape its prompt asks for (the json tags of the Go structs on
// main), then mapped to the camelCase domain types in `@monogatari/rpc/content`.

/** A segment as the prompts ask for it: `{"t": text}` for kana, `{"t": kanji, "r": reading}` for kanji. */
const wireSeg = Schema.Struct({ t: Schema.String, r: Schema.optionalKey(Schema.String) })
type WireSeg = typeof wireSeg.Type

/** Go's Seg has `r,omitempty`, so an empty reading is the same as none. */
const toSeg = (s: WireSeg): Seg =>
  s.r === undefined || s.r === '' ? { text: s.t } : { text: s.t, reading: s.r }

/** One line, as line.txt and each entry of script.txt ask for it (Go's LineData). */
const wireLine = Schema.Struct({
  chunks: Schema.Array(Schema.Array(wireSeg)),
  accepted_orders: Schema.Array(Schema.Array(Schema.Int)),
  english: Schema.String,
  quiz: Schema.Struct({
    question: Schema.String,
    options: Schema.Array(Schema.String),
    answer: Schema.Int,
    explanation: Schema.String,
  }),
})

const toLine = (w: typeof wireLine.Type): LineData => ({
  chunks: w.chunks.map((c) => c.map(toSeg)),
  acceptedOrders: w.accepted_orders,
  english: w.english,
  quiz: w.quiz,
})

const decodeLine = (raw: unknown): Result.Result<LineData, string> =>
  Result.map(decodeResult(wireLine)(raw), toLine)

/** The plan, as plan.txt asks for it (Go's Plan, Character, Briefing, Word, and LinePlan). */
const wirePlan = Schema.Struct({
  scenario: Schema.Struct({
    title: Schema.String,
    setting: Schema.String,
    premise: Schema.String,
    mood: Schema.String,
  }),
  characters: Schema.Array(
    Schema.Struct({
      player: Schema.Int,
      name: Schema.String,
      emoji: Schema.String,
      personality: Schema.String,
      speech_style: Schema.String,
    }),
  ),
  briefings: Schema.Array(
    Schema.Struct({
      player: Schema.Int,
      reading: Schema.String,
      reading_en: Schema.String,
      goal: Schema.String,
      teach: Schema.String,
      words: Schema.Array(
        Schema.Struct({ jp: Schema.String, reading: Schema.String, en: Schema.String }),
      ),
    }),
  ),
  line_plan: Schema.Array(
    Schema.Struct({
      index: Schema.Int,
      player: Schema.Int,
      beat: Schema.String,
      grammar: Schema.String,
      mood: Schema.String,
    }),
  ),
})

const toPlan = (w: typeof wirePlan.Type): Plan => ({
  scenario: w.scenario,
  characters: w.characters.map(({ speech_style, ...c }) => ({ ...c, speechStyle: speech_style })),
  briefings: w.briefings.map(({ reading_en, ...b }) => ({ ...b, readingEn: reading_en })),
  linePlan: w.line_plan,
})

const decodePlan = (raw: unknown): Result.Result<Plan, string> =>
  Result.map(decodeResult(wirePlan)(raw), toPlan)

/** A reading annotation, as annotate.txt asks for it (Go's RSentence, RWord, and RGrammar). */
const wireAnnotation = Schema.Struct({
  sentences: Schema.Array(
    Schema.Struct({
      words: Schema.Array(
        Schema.Struct({
          segs: Schema.Array(wireSeg),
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
  ),
})

const toAnnotation = (
  w: typeof wireAnnotation.Type,
): { readonly sentences: ReadonlyArray<AnnotationDraft> } => ({
  sentences: w.sentences.map((s) => ({
    words: s.words.map((wd) => ({ ...wd, segs: wd.segs.map(toSeg) })),
    en: s.en,
    grammar: s.grammar,
  })),
})

const decodeAnnotation = (raw: unknown) =>
  Result.map(decodeResult(wireAnnotation)(raw), toAnnotation)

// The grammar exercises, the verdicts, and the judges below already use the prompts' names
// (`uses_grammar`, `answer_ok`, `bad_orders`), so their wire shape is their decoded shape.

const choiceItemSchema = Schema.Struct({
  sentence: Schema.String,
  options: Schema.Array(Schema.String),
  answer: Schema.Int,
  english: Schema.String,
  explanation: Schema.String,
})
const writeItemSchema = Schema.Struct({
  stem: Schema.String,
  task: Schema.String,
  model: Schema.String,
  english: Schema.String,
})
const choiceBatchSchema = Schema.Struct({
  items: Schema.Array(choiceItemSchema),
})
const writeBatchSchema = Schema.Struct({
  items: Schema.Array(writeItemSchema),
})

/** The checked judge verdict: only the fields the Go code reads, each optional. */
const verdictSchema = Schema.Struct({
  natural: Schema.optionalKey(Schema.Boolean),
  answer_ok: Schema.optionalKey(Schema.Boolean),
  bad_orders: Schema.optionalKey(Schema.Array(Schema.Int)),
  narration: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(Schema.String),
})
const choiceCheckSchema = Schema.Struct({
  correct: Schema.optionalKey(Schema.Array(Schema.Int)),
  uses_grammar: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(Schema.String),
})
const writeJudgeSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  fixed: Schema.optionalKey(Schema.String),
  feedback: Schema.optionalKey(Schema.String),
})

/** The error message when the model's reply is not JSON, or null when it parses. */
const parseJSON = (text: string): Result.Result<unknown, string> => {
  const reply = extractJSON(text)
  try {
    return Result.succeed(parseUnknown(reply))
  } catch (error) {
    return Result.fail(`invalid JSON: ${String(error)}`)
  }
}

/** Pulls the first JSON object out of the reply, as the Go writer's extractJSON does. */
export const extractJSON = (s: string): string => {
  const i = s.indexOf('{')
  const j = s.lastIndexOf('}')
  if (i < 0 || j < i) return s
  return s.slice(i, j + 1)
}

const LEVELS = new Set(['N5', 'N4', 'N3', 'N2', 'N1'])

/** Drops spaces and line breaks, to compare an annotation with the sentence it must give back. */
const squash = (s: string): string => s.replace(/\s+/gu, '')

/**
 * Makes sure the model kept the text and gave usable help. Returns an error
 * message, or null when the annotation is good. Grammar ranges that point past
 * the words are removed from the sentences in place.
 */
export type AnnotationDraft = {
  readonly words: ReadonlyArray<ReadingSentence['words'][number]>
  readonly en: string
  readonly grammar: ReadonlyArray<ReadingSentence['grammar'][number]>
}

/** The annotation with its grammar ranges that fit the words, and an error when it is not usable. */
export const checkAnnotation = (
  a: ReadonlyArray<AnnotationDraft>,
  raw: ReadonlyArray<string>,
): { readonly error: string | null; readonly sentences: Array<ReadingSentence> } => {
  const sentences: Array<{
    words: Array<ReadingSentence['words'][number]>
    en: string
    grammar: Array<ReadingSentence['grammar'][number]>
  }> = a.map((s) => ({ words: [...s.words], en: s.en, grammar: [...s.grammar] }))
  if (a.length !== raw.length) {
    return {
      error: `${a.length} sentences, but the text has ${raw.length}. Return one entry per numbered sentence`,
      sentences,
    }
  }
  for (let i = 0; i < a.length; i++) {
    const s = sentences[i]
    if (s === undefined || s.words.length === 0)
      return { error: `sentence ${i} has no words`, sentences }
    let text = ''
    for (const w of s.words) {
      text += w.segs.map((sg) => sg.text).join('')
      for (const sg of w.segs) {
        if ((sg.reading === undefined || sg.reading === '') && hasHan(sg.text)) {
          return {
            error: `sentence ${i}: ${JSON.stringify(sg.text)} has kanji without a reading`,
            sentences,
          }
        }
      }
      if (w.level !== '' && !LEVELS.has(w.level)) {
        return {
          error: `sentence ${i}: level ${JSON.stringify(w.level)} is not N5 to N1`,
          sentences,
        }
      }
    }
    const got = squash(text)
    const want = squash(raw[i] ?? '')
    if (got !== want) {
      return {
        error: `sentence ${i}: the words give ${JSON.stringify(got)}, but the sentence is ${JSON.stringify(want)}. Keep every character`,
        sentences,
      }
    }
    s.grammar = s.grammar.filter(
      (g) => g.pattern !== '' && g.from >= 0 && g.to >= g.from && g.to < s.words.length,
    )
  }
  return { error: null, sentences }
}

/** How the prompt lists a question that already exists: Go's `strings.TrimSpace(e.Sentence + e.Stem)`. */
const existingText = (e: Exercise): string => (e._tag === 'Choice' ? e.sentence : e.stem).trim()

/** The write exercises in a checked batch, with the vocabulary level set. */
const checkedWriteItems = (
  items: ReadonlyArray<typeof writeItemSchema.Type>,
  level: string,
): Array<Exercise> =>
  items.flatMap((e) => {
    const checked = checkWrite(e)
    return checked.ok ? [{ ...checked.exercise, level }] : []
  })

/** The choice exercises in a checked batch, with the vocabulary level set. */
const checkedChoiceItems = (
  items: ReadonlyArray<typeof choiceItemSchema.Type>,
  level: string,
): Array<Exercise> =>
  items.flatMap((e) => {
    const checked = checkChoice(e)
    return checked.ok ? [{ ...checked.exercise, level }] : []
  })

/** One accepted order of a line's chunks, as the judge prompt shows it. */
const orderText = (d: LineData, o: ReadonlyArray<number>): string =>
  o.map((i) => chunkText(d.chunks[i] ?? [])).join(' | ')

/** A line of the script, emitted by its line-plan index. */
export type ScriptEntry = { readonly index: number; readonly line: LineData }

/** The state of one `scriptStream` run, shared by the fibers that settle its lines. */
type ScriptRun = {
  readonly settings: WriterSettings
  readonly plan: Plan
  readonly players: ReadonlyArray<PlayerInfo>
  readonly solo: boolean
  readonly queue: Queue.Queue<ScriptEntry, GenerateError | Cause.Done>
  /** Lines that passed the structural checks, as they arrive from the stream. */
  readonly valid: Array<LineData | null>
  readonly fibers: FiberSet.FiberSet<void, never>
  /** How many objects the stream has given so far. */
  seen: number
}

/** The JLPT level of the player who speaks line i. */
const levelOfLine = (run: ScriptRun, i: number): string =>
  jlptOf(run.players[run.plan.linePlan[i]?.player ?? 0]?.level ?? 'N5')

/** The checked streamed lines before line i, which a rewrite of line i follows. */
const historyBefore = (run: ScriptRun, i: number): Array<TLine> => {
  const hist: Array<TLine> = []
  for (let j = 0; j < i; j++) {
    const v = run.valid[j]
    if (v === null || v === undefined) continue
    hist.push({
      name: run.plan.characters[run.plan.linePlan[j]?.player ?? 0]?.name ?? '',
      jp: sentence(v, identity(v.chunks.length)),
      en: v.english,
    })
  }
  return hist
}

/** The script prompt's view of each planned line. */
const scriptLines = (plan: Plan, players: ReadonlyArray<PlayerInfo>): Array<ScriptLine> =>
  plan.linePlan.map((lp, i) => {
    const pl = players[lp.player]
    const level = jlptOf(pl?.level ?? 'N5')
    const rng = chunkRange[level] ?? [3, 11]
    return {
      index: i,
      minChunks: rng[0],
      maxChunks: rng[1],
      name: plan.characters[lp.player]?.name ?? '',
      level,
      pos: pl?.pos ?? 'lower',
      levelDesc: pl?.levelDesc ?? '',
      beat: lp.beat,
      gram: lp.grammar,
    }
  })

/** One streamed object as JSON, or the error when it does not parse. */
const parseObject = (raw: string): Result.Result<unknown, string> =>
  Result.mapError(
    Result.try(() => parseUnknown(raw)),
    () => 'invalid JSON',
  )

/**
 * Pulls the objects out of the first JSON array in a stream of text, each as
 * soon as it closes, like the Go objSplit. Each call feeds the next piece and
 * returns the objects it completed.
 */
const objectSplitter = (): ((s: string) => Array<string>) => {
  let inArr = false
  let inStr = false
  let esc = false
  let depth = 0
  let cur = ''
  return (s) => {
    const out: Array<string> = []
    for (const c of s) {
      if (!inArr) {
        inArr = c === '['
        continue
      }
      if (depth === 0 && c !== '{') continue
      cur += c
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
      } else if (c === '"') {
        inStr = true
      } else if (c === '{') {
        depth++
      } else if (c === '}') {
        depth--
        if (depth === 0) {
          out.push(cur)
          cur = ''
        }
      }
    }
    return out
  }
}

const checkedLine = (d: LineData, level: string): LineData => {
  const checked = lineErr(d, level)
  return checked.ok ? checked.line : d
}

export class Writer extends Context.Service<
  Writer,
  {
    /** Writes the plan: scenario, characters, briefings, and one beat per line. */
    readonly plan: (
      settings: WriterSettings,
      players: ReadonlyArray<PlayerInfo>,
      nLines: number,
    ) => Effect.Effect<Plan, WriterFailure>
    /** Writes one line, given the plan, the players, its index, and the lines written before it. */
    readonly line: (
      settings: WriterSettings,
      plan: Plan,
      players: ReadonlyArray<PlayerInfo>,
      index: number,
      history: ReadonlyArray<TLine>,
    ) => Effect.Effect<LineData, WriterFailure>
    /**
     * Writes the whole script in one streamed call, so it reads as one scene, as
     * the Go genScript does. Each line is emitted by its line-plan index as soon
     * as it is parsed, checked, and (with `judge` on) judged. Lines that are bad
     * or missing are rewritten one at a time, with the checked streamed lines
     * before them as history, and emitted when they are done. A line that
     * cannot be written is not emitted, so the stream ends with fewer entries.
     */
    readonly scriptStream: (
      settings: WriterSettings,
      plan: Plan,
      players: ReadonlyArray<PlayerInfo>,
    ) => Stream.Stream<ScriptEntry, WriterFailure>
    /**
     * Collects `scriptStream` into one entry per plan line; a null entry could
     * not be written.
     */
    readonly script: (
      settings: WriterSettings,
      plan: Plan,
      players: ReadonlyArray<PlayerInfo>,
    ) => Effect.Effect<ReadonlyArray<LineData | null>, WriterFailure>
    /** Annotates a batch of sentences (the caller sends five at a time). */
    readonly annotate: (
      settings: WriterSettings,
      raw: ReadonlyArray<string>,
      level: string,
    ) => Effect.Effect<ReadonlyArray<ReadingSentence>, WriterFailure>
    /**
     * Writes `n` grammar questions of one kind for a point, without storing them.
     * `existing` are the pool's questions, shown to the model so it does not repeat them.
     */
    readonly exercises: (
      settings: WriterSettings,
      g: GrammarPoint,
      level: string,
      kind: 'choice' | 'write',
      n: number,
      existing?: ReadonlyArray<Exercise>,
    ) => Effect.Effect<ReadonlyArray<Exercise>, WriterFailure>
    /** Asks a model whether a written answer is right. Always returns a verdict; `checked` is false when no model answered. */
    readonly judgeWrite: (
      settings: WriterSettings,
      g: GrammarPoint,
      e: Exercise,
      answer: string,
    ) => Effect.Effect<Verdict>
  }
>()('monogatari/ai/Writer') {
  static readonly layer = Effect.gen(function* () {
    const llm = yield* LanguageModel

    /** True when no key is set, so the writer plays the mock content. */
    const offline = (settings: WriterSettings): boolean => pickAdapter(settings) === null

    /** The models the reviewer calls try: the first model of the writer's list. */
    const reviewerModel = (settings: WriterSettings): string => {
      const adapter = pickAdapter(settings)
      if (adapter === null) return ''
      return modelsFor(adapter, settings)[0] ?? ''
    }

    const judgeLine = Effect.fnUntraced(function* (
      settings: WriterSettings,
      d: LineData,
      level: string,
      solo: boolean,
    ): Effect.fn.Return<LineData, GenerateError> {
      if (settings.judge !== true || offline(settings)) return d
      const orders = d.acceptedOrders.map((o) => orderText(d, o))
      const prompt = judgePrompt({
        level,
        sentence: sentence(d, identity(d.chunks.length)),
        english: d.english,
        orders,
        quiz: d.quiz,
        solo,
      })
      // A broken review prompt must not reject a line that passed the checks.
      if (typeof prompt !== 'string') return d
      const reply = yield* llm
        .chat(settings, reviewerModel(settings), [{ role: 'user', content: prompt }], true)
        .pipe(Effect.result)
      if (Result.isFailure(reply)) {
        yield* Effect.logWarning(`judge skipped: ${describe(reply.failure)}`)
        return d
      }
      const parsed = parseJSON(reply.success)
      if (Result.isFailure(parsed)) {
        yield* Effect.logWarning('judge skipped: invalid JSON')
        return d
      }
      const verdict = Schema.decodeUnknownResult(verdictSchema)(parsed.success)
      if (Result.isFailure(verdict)) {
        yield* Effect.logWarning('judge skipped: invalid JSON')
        return d
      }
      const v = verdict.success
      const note = v.note ?? ''
      if (v.natural !== true) {
        return yield* new GenerateError({
          message: `a reviewer says the sentence is unnatural or ungrammatical: ${note}`,
        })
      }
      if (v.narration === true && !solo) {
        return yield* new GenerateError({
          message:
            'the line is narration. It must be something the character says aloud to the others',
        })
      }
      if (v.answer_ok !== true) {
        return yield* new GenerateError({
          message: `a reviewer says the quiz answer is wrong or ambiguous: ${note}`,
        })
      }
      const bad = v.bad_orders ?? []
      const keep = d.acceptedOrders.filter((_, i) => i === 0 || !bad.includes(i))
      if (keep.length < d.acceptedOrders.length) {
        yield* Effect.logInfo(
          `judge dropped ${d.acceptedOrders.length - keep.length} accepted order(s)`,
        )
      }
      return { ...d, acceptedOrders: keep }
    })

    const genLine = Effect.fnUntraced(function* (
      settings: WriterSettings,
      plan: Plan,
      ps: ReadonlyArray<PlayerInfo>,
      i: number,
      hist: ReadonlyArray<TLine>,
      retries = 0,
    ): Effect.fn.Return<LineData, WriterFailure> {
      if (offline(settings)) return mockLine(i)
      const lp = plan.linePlan[i]
      const speakerInfo = ps[lp?.player ?? 0]
      const speaker = plan.characters[lp?.player ?? 0]
      if (lp === undefined || speakerInfo === undefined || speaker === undefined) {
        return yield* new GenerateError({ message: `line ${i} has no plan entry or speaker` })
      }
      const prev = i > 0 ? (plan.linePlan[i - 1]?.beat ?? '') : '(none, this is the opening)'
      const next =
        i + 1 < plan.linePlan.length
          ? (plan.linePlan[i + 1]?.beat ?? '')
          : '(none, this is the ending)'
      // The prompts show the JLPT level as the short form, while the checks read the full label's level.
      const jlpt = jlptOf(speakerInfo.level)
      const rng = chunkRange[jlpt] ?? [3, 11]
      const prompt = linePrompt(plan, {
        i,
        history: hist,
        prev,
        beat: lp.beat,
        next,
        speaker,
        level: jlpt,
        pos: speakerInfo.pos,
        levelDesc: speakerInfo.levelDesc,
        grammar: lp.grammar,
        minChunks: rng[0],
        maxChunks: rng[1],
        solo: ps.length === 1,
      })
      if (typeof prompt !== 'string') return yield* new GenerateError({ message: prompt.message })
      const written = yield* llm.generate(`line ${i}`, settings, prompt, decodeLine, (d) => {
        const checked = lineErr(d, jlpt)
        return checked.ok ? null : checked.error
      })
      const checked = checkedLine(written, jlpt)
      const judged = yield* judgeLine(settings, checked, jlpt, ps.length === 1).pipe(Effect.result)
      if (Result.isFailure(judged)) {
        // A line the judge rejects is asked for again, as the Go generate loop does. One retry only,
        // so a judge that keeps rejecting cannot loop forever.
        yield* Effect.logWarning(`line ${i} rejected: ${judged.failure.message}`)
        if (retries >= 1) return yield* judged.failure
        return yield* genLine(settings, plan, ps, i, hist, retries + 1)
      }
      return judged.success
    })

    const plan: Writer['Service']['plan'] = Effect.fn('Writer.plan')(
      function* (settings, players, nLines) {
        if (offline(settings)) return mockPlan(toMockPlayers(players), nLines)
        const prompt = planPrompt(players, nLines)
        if (typeof prompt !== 'string') return yield* new GenerateError({ message: prompt.message })
        const n = players.length
        const written = yield* llm.generate('plan', settings, prompt, decodePlan, (p) => {
          const checked = checkPlan(p, n, nLines)
          return checked.ok ? null : checked.error
        })
        const checked = checkPlan(written, n, nLines)
        return checked.ok ? checked.plan : written
      },
    )

    const line: Writer['Service']['line'] = Effect.fn('Writer.line')(
      function* (settings, planValue, players, index, history) {
        return yield* genLine(settings, planValue, players, index, history)
      },
    )

    /** Rewrites line i on its own unless the streamed line d passes the judge, then emits it. */
    const settle = Effect.fnUntraced(function* (
      run: ScriptRun,
      i: number,
      d: LineData | null,
    ): Effect.fn.Return<void> {
      if (d !== null) {
        const judged = yield* judgeLine(run.settings, d, levelOfLine(run, i), run.solo).pipe(
          Effect.result,
        )
        if (Result.isSuccess(judged)) {
          yield* Queue.offer(run.queue, { index: i, line: judged.success })
          return
        }
        yield* Effect.logWarning(`line ${i} rejected: ${judged.failure.message}`)
      }
      const hist = historyBefore(run, i)
      const written = yield* genLine(run.settings, run.plan, run.players, i, hist).pipe(
        Effect.result,
      )
      if (Result.isFailure(written)) {
        yield* Effect.logWarning(`line ${i} failed: ${written.failure.message}`)
        return
      }
      yield* Queue.offer(run.queue, { index: i, line: written.success })
    })

    /** Takes the next object of the streamed script: checks it, and settles its line in its own fiber. */
    const takeObject = Effect.fnUntraced(function* (run: ScriptRun, raw: string) {
      const i = run.seen
      run.seen++
      if (i >= run.plan.linePlan.length) return
      const decoded = Result.flatMap(parseObject(raw), decodeLine)
      if (Result.isFailure(decoded)) {
        yield* Effect.logWarning(`line ${i} rejected: invalid JSON`)
        yield* FiberSet.run(run.fibers, settle(run, i, null))
        return
      }
      const checked = lineErr(decoded.success, levelOfLine(run, i))
      if (!checked.ok) {
        yield* Effect.logWarning(`line ${i} rejected: ${checked.error}`)
        yield* FiberSet.run(run.fibers, settle(run, i, null))
        return
      }
      run.valid[i] = checked.line
      yield* FiberSet.run(run.fibers, settle(run, i, checked.line))
    })

    const writeScript = Effect.fn('Writer.scriptStream')(function* (
      settings: WriterSettings,
      planValue: Plan,
      players: ReadonlyArray<PlayerInfo>,
      queue: Queue.Queue<ScriptEntry, GenerateError | Cause.Done>,
    ) {
      const n = planValue.linePlan.length
      if (offline(settings)) {
        for (let i = 0; i < n; i++) yield* Queue.offer(queue, { index: i, line: mockLine(i) })
        yield* Queue.end(queue)
        return
      }
      const solo = players.length === 1
      const prompt = scriptPrompt(planValue, scriptLines(planValue, players), solo)
      const run: ScriptRun = {
        settings,
        plan: planValue,
        players,
        solo,
        queue,
        valid: Array.from<LineData | null>({ length: n }).fill(null),
        fibers: yield* FiberSet.make<void, never>(),
        seen: 0,
      }
      const adapter = pickAdapter(settings)
      const models = adapter === null ? [] : modelsFor(adapter, settings)
      if (typeof prompt === 'string' && models.length > 0) {
        for (let attempt = 0; attempt < 2 && run.seen === 0; attempt++) {
          const model = models[attempt % models.length] ?? ''
          const split = objectSplitter()
          const streamed = yield* llm
            .chatStream(settings, model, [{ role: 'user', content: prompt }], true)
            .pipe(
              Stream.map(split),
              Stream.flattenIterable,
              Stream.runForEach((raw) => takeObject(run, raw)),
              Effect.result,
            )
          if (Result.isFailure(streamed)) {
            yield* Effect.logWarning(
              `script attempt ${attempt + 1} (${model}): ${describe(streamed.failure)}`,
            )
          } else {
            yield* Effect.logInfo(`script streamed via ${model}`)
          }
        }
      }
      for (let i = run.seen; i < n; i++) yield* FiberSet.run(run.fibers, settle(run, i, null))
      yield* FiberSet.awaitEmpty(run.fibers)
      yield* Queue.end(queue)
    })

    const scriptStream: Writer['Service']['scriptStream'] = (settings, planValue, players) =>
      Stream.callback<ScriptEntry, GenerateError>((queue) =>
        writeScript(settings, planValue, players, queue),
      )

    const script: Writer['Service']['script'] = Effect.fn('Writer.script')(
      function* (settings, planValue, players) {
        const out: Array<LineData | null> = Array.from<LineData | null>({
          length: planValue.linePlan.length,
        }).fill(null)
        const entries = yield* Stream.runCollect(scriptStream(settings, planValue, players))
        for (const e of entries) out[e.index] = e.line
        return out
      },
    )

    const annotate: Writer['Service']['annotate'] = Effect.fn('Writer.annotate')(
      function* (settings, raw, level) {
        if (offline(settings)) return mockAnnotation(raw)
        const prompt = annotatePrompt(raw, level)
        if (typeof prompt !== 'string') return yield* new GenerateError({ message: prompt.message })
        const out = yield* llm.generate(
          'annotate',
          settings,
          prompt,
          decodeAnnotation,
          (a) => checkAnnotation(a.sentences, raw).error,
        )
        return checkAnnotation(out.sentences, raw).sentences
      },
    )

    const verifyChoice = Effect.fnUntraced(function* (
      settings: WriterSettings,
      g: GrammarPoint,
      e: Exercise,
    ): Effect.fn.Return<string | null> {
      if (settings.judge !== true) return null
      const prompt = grammarCheckPrompt(g, e)
      // A broken review prompt must not reject a question that passed the checks.
      if (typeof prompt !== 'string') return null
      const reply = yield* llm
        .chat(settings, reviewerModel(settings), [{ role: 'user', content: prompt }], true)
        .pipe(Effect.result)
      if (Result.isFailure(reply)) {
        yield* Effect.logWarning(`question review skipped: ${describe(reply.failure)}`)
        return null
      }
      const parsed = parseJSON(reply.success)
      if (Result.isFailure(parsed)) return null
      const verdict = Schema.decodeUnknownResult(choiceCheckSchema)(parsed.success)
      if (Result.isFailure(verdict)) return null
      const v = verdict.success
      const note = v.note ?? ''
      const correct = v.correct ?? []
      const answer = e._tag === 'Choice' ? e.answer : -1
      if (correct.length !== 1 || correct[0] !== answer) {
        return `${g.pattern}: reviewer found correct options ${JSON.stringify(correct)}, marked ${answer}. ${note}`
      }
      if (v.uses_grammar !== true) {
        return `${g.pattern}: the question does not test the grammar point. ${note}`
      }
      return null
    })

    const exercises: Writer['Service']['exercises'] = Effect.fn('Writer.exercises')(function* (
      settings,
      g,
      level,
      kind,
      n,
      existing = [],
    ) {
      if (offline(settings)) return mockExercises(kind, n)
      const seen = existing.map(existingText)
      const vocab = levelDesc[jlptOf(level)] ?? ''
      const batch = Math.min(Math.max(n, 4), 8)
      const prompt =
        kind === 'write'
          ? grammarWritePrompt({ g, n: batch, existing: seen, vocab, vocabLevel: level })
          : grammarChoicePrompt({ g, n: batch, existing: seen, vocab, vocabLevel: level })
      if (typeof prompt !== 'string') return yield* new GenerateError({ message: prompt.message })
      const keep: Array<Exercise> = []
      if (kind === 'write') {
        const written = yield* llm.generate(
          'grammar write',
          settings,
          prompt,
          decodeResult(writeBatchSchema),
          (r) => {
            const good: Array<Exercise> = []
            let last = 'no items'
            for (const e of r.items) {
              const checked = checkWrite(e)
              if (!checked.ok) {
                last = checked.error
                continue
              }
              good.push({ ...checked.exercise, level })
            }
            return good.length === 0 ? `no usable item: ${last}` : null
          },
        )
        return checkedWriteItems(written.items, level)
      }
      const written = yield* llm.generate(
        'grammar choice',
        settings,
        prompt,
        decodeResult(choiceBatchSchema),
        (r) => {
          const good: Array<Exercise> = []
          let last = 'no items'
          for (const e of r.items) {
            const checked = checkChoice(e)
            if (!checked.ok) {
              last = checked.error
              continue
            }
            good.push({ ...checked.exercise, level })
          }
          return good.length === 0 ? `no usable item: ${last}` : null
        },
      )
      for (const e of checkedChoiceItems(written.items, level)) {
        const verified = yield* verifyChoice(settings, g, e)
        if (verified !== null) {
          yield* Effect.logInfo(`question rejected: ${verified}`)
          continue
        }
        keep.push(e)
      }
      return keep
    })

    const judgeWrite: Writer['Service']['judgeWrite'] = Effect.fn('Writer.judgeWrite')(
      function* (settings, g, e, answer) {
        if (offline(settings)) {
          return {
            ok: true,
            fixed: '',
            feedback:
              'Offline mock: your answer was not checked. Compare it with the model answer.',
            checked: false,
          }
        }
        const unchecked: Verdict = {
          ok: false,
          fixed: '',
          feedback: 'No one could check this answer. Compare it with the model answer.',
          checked: false,
        }
        const level = e.level !== '' ? e.level : g.level
        const prompt = grammarJudgePrompt(g, e, answer, level)
        if (typeof prompt !== 'string') return unchecked
        const adapter = pickAdapter(settings)
        const models = adapter === null ? [] : modelsFor(adapter, settings)
        let last = 'no attempt was made'
        for (let attempt = 0; attempt < 2; attempt++) {
          const model = models[attempt % Math.max(models.length, 1)] ?? ''
          const reply = yield* llm
            .chat(settings, model, [{ role: 'user', content: prompt }], true)
            .pipe(Effect.result)
          if (Result.isFailure(reply)) {
            last = describe(reply.failure)
            continue
          }
          const parsed = parseJSON(reply.success)
          if (Result.isFailure(parsed)) {
            last = 'invalid verdict'
            continue
          }
          const verdict = Schema.decodeUnknownResult(writeJudgeSchema)(parsed.success)
          const feedback = Result.isSuccess(verdict) ? (verdict.success.feedback ?? '') : ''
          if (Result.isFailure(verdict) || feedback.trim() === '') {
            last = 'invalid verdict'
            continue
          }
          return {
            ok: verdict.success.ok === true,
            fixed: verdict.success.fixed ?? '',
            feedback,
            checked: true,
          }
        }
        yield* Effect.logWarning(`write judge failed: ${last}`)
        return unchecked
      },
    )

    return Writer.of({ plan, line, scriptStream, script, annotate, exercises, judgeWrite })
  }).pipe(Effect.withSpan('Writer.layer'))
}

/** True when a key picks a backend, so the writer is online. */
export const isOnline = (settings: WriterSettings): boolean => pickAdapter(settings) !== null

export { checkNotation }

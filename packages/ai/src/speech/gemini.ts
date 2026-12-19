import { Context, Effect, Result, Schema } from 'effect'
import { parseUnknown } from '../prompts/template.ts'
import { HttpClient, HttpClientRequest } from 'effect/http'
import type { LineData, Pron } from '@monogatari/rpc/content'
import { GeminiError } from '../errors.ts'
import { identity, sentence } from '../story/model.ts'
import { hearPrompt } from '../prompts/prompts.ts'

/**
 * The Gemini generateContent client the pronunciation judge and the speaking
 * drills use. It sends audio inline, asks for JSON, and tries twice, as
 * internal/game/hear.go and drill.go do on main. The key is passed on each
 * call, so a key saved in Settings applies without a restart.
 */

/** The model the hybrid tutor and the drills hear students with. */
export const HEAR_MODEL = 'gemini-4-hydrogen'

export const GEMINI_API_BASE = `https://${'generativelanguage.googleapis.com'}/v1beta/models`

export type GeminiPart =
  | { readonly text: string }
  | { readonly inlineData: { readonly mimeType: string; readonly data: string } }

export type ThinkingLevel = 'low' | 'medium' | 'high'

/** A base64 string from a byte array, for inline audio. */
export const base64 = (bytes: Uint8Array): string => {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i] ?? 0)
  return globalThis.btoa(out)
}

/** The request body for one generateContent call. */
export const generateContentBody = (
  parts: ReadonlyArray<GeminiPart>,
  thinking: ThinkingLevel,
): Record<string, unknown> => ({
  contents: [{ role: 'user', parts }],
  generationConfig: {
    responseMimeType: 'application/json',
    thinkingConfig: { thinkingLevel: thinking },
  },
})

const truncate = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s)

const replyText = Schema.Struct({
  candidates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        content: Schema.optionalKey(
          Schema.Struct({
            parts: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
          }),
        ),
      }),
    ),
  ),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})

export class Gemini extends Context.Service<
  Gemini,
  {
    /**
     * Sends one request to Hydrogen and decodes its JSON into `out`. It tries
     * twice, and `check` can reject an answer to make it try again.
     */
    readonly ask: <A>(
      key: string,
      parts: ReadonlyArray<GeminiPart>,
      thinking: ThinkingLevel,
      decode: (raw: unknown) => Result.Result<A, string>,
      check: (value: A) => string | null,
    ) => Effect.Effect<A, GeminiError>
  }
>()('monogatari/ai/Gemini') {
  static readonly layer = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient

    const ask: Gemini['Service']['ask'] = Effect.fn('Gemini.ask')(
      function* (key, parts, thinking, decode, check) {
        const url = `${GEMINI_API_BASE}/${HEAR_MODEL}:generateContent?key=${encodeURIComponent(key)}`
        const request = HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeaders({ 'Content-Type': 'application/json' }),
          HttpClientRequest.bodyJsonUnsafe(generateContentBody(parts, thinking)),
        )
        let last = 'no attempt was made'
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = yield* client.execute(request).pipe(Effect.result)
          if (Result.isFailure(response)) {
            last = String(response.failure.message ?? response.failure)
            continue
          }
          const text = yield* response.success.text.pipe(Effect.result)
          if (Result.isFailure(text)) {
            last = String(text.failure.message ?? text.failure)
            continue
          }
          if (response.success.status !== 200) {
            last = `gemini ${response.success.status}: ${truncate(text.success, 300)}`
            continue
          }
          const parsed = Result.try(() => parseUnknown(text.success))
          if (Result.isFailure(parsed)) {
            last = 'invalid response'
            continue
          }
          const decoded = Schema.decodeUnknownResult(replyText)(parsed.success)
          if (Result.isFailure(decoded)) {
            last = 'invalid response'
            continue
          }
          if (decoded.success.error !== undefined) {
            last = `gemini: ${decoded.success.error.message}`
            continue
          }
          const reply = (decoded.success.candidates ?? [])
            .flatMap((c) => c.content?.parts ?? [])
            .map((p) => p.text ?? '')
            .join('')
          const value = parseJSON(reply)
          if (Result.isFailure(value)) {
            last = 'invalid JSON'
            continue
          }
          const out = decode(value.success)
          if (Result.isFailure(out)) {
            last = out.failure
            continue
          }
          const rejected = check(out.success)
          if (rejected !== null) {
            last = rejected
            continue
          }
          return out.success
        }
        return yield* new GeminiError({ message: last })
      },
    )

    return Gemini.of({ ask })
  }).pipe(Effect.withSpan('Gemini.layer'))
}

/** Pulls the first JSON object out of the reply. */
const extractJSON = (s: string): string => {
  const i = s.indexOf('{')
  const j = s.lastIndexOf('}')
  if (i < 0 || j < i) return s
  return s.slice(i, j + 1)
}

/** Parses the reply as JSON, returning an error message when it is not JSON. */
export const parseJSON = (text: string): Result.Result<unknown, string> => {
  try {
    return Result.succeed(parseUnknown(extractJSON(text)))
  } catch (error) {
    return Result.fail(`invalid JSON: ${String(error)}`)
  }
}

/** The kana reading of a line: the furigana of each kanji and the kana around it. */
export const kana = (d: Pick<LineData, 'chunks'>): string =>
  d.chunks
    .map((c) =>
      c.map((s) => (s.reading !== undefined && s.reading !== '' ? s.reading : s.text)).join(''),
    )
    .join('')

const pronSchema = Schema.Struct({
  score: Schema.optionalKey(Schema.Finite),
  heard: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  tips: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        part: Schema.optionalKey(Schema.String),
        note: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
})

/**
 * The pronunciation judge on Gemini 4 Hydrogen. It always returns a verdict:
 * one with `checked` false when no model could hear the reading.
 */
export const judgePronunciation = Effect.fn('Pronunciation.judge')(function* (
  gemini: Gemini['Service'],
  key: string,
  d: LineData,
  level: string,
  pos: string,
  wav: Uint8Array,
) {
  if (key === '') {
    return {
      score: 0,
      heard: '',
      summary: 'No Gemini key is set, so no one checked your reading.',
      tips: [],
      checked: false,
    } satisfies Pron
  }
  const unchecked: Pron = {
    score: 0,
    heard: '',
    summary: 'No one could check your reading this time.',
    tips: [],
    checked: false,
  }
  const prompt = hearPrompt({
    level,
    pos,
    sentence: sentence(d, identity(d.chunks.length)),
    kana: kana(d),
    english: d.english,
  })
  if (typeof prompt !== 'string') return unchecked
  const parts: ReadonlyArray<GeminiPart> = [
    { text: prompt },
    { inlineData: { mimeType: 'audio/wav', data: base64(wav) } },
  ]
  const reply = yield* gemini
    .ask(
      key,
      parts,
      'low',
      (raw) => Result.mapError(Schema.decodeUnknownResult(pronSchema)(raw), (e) => e.message),
      (p) => ((p.summary ?? '').trim() === '' ? 'invalid verdict' : null),
    )
    .pipe(Effect.result)
  if (Result.isFailure(reply)) {
    yield* Effect.logWarning(`reading judge failed: ${reply.failure.message}`)
    return unchecked
  }
  const p = reply.success
  const tips = (p.tips ?? []).slice(0, 3).map((t) => ({ part: t.part ?? '', note: t.note ?? '' }))
  return {
    score: Math.max(0, Math.min(100, Math.round(p.score ?? 0))),
    heard: p.heard ?? '',
    summary: p.summary ?? '',
    tips,
    checked: true,
  } satisfies Pron
})

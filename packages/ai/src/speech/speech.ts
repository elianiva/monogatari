import { Context, Effect, Result } from 'effect'
import { parseUnknown } from '../prompts/template.ts'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { NoAudioError, NoSpeechKeyError, SpeechError } from '../errors.ts'
import { base64 } from './gemini.ts'

/**
 * Text to speech: Fish Audio S3 Pro when the admin picked it for a hybrid
 * engine, otherwise Gemini TTS, with the Fish-to-Gemini fallback. Ported from
 * internal/tutor/say.go, fish.go, and hybrid.go on main. Only what speech
 * needs is kept: no Discord audio, resampling, or Opus.
 */

export const TTS_MODEL = 'gemini-3.8-flash-lite-tts'
export const TTS_SAMPLE_RATE = 24000
/** 元気な女性, the most used Japanese voice in Fish Audio's library. */
export const DEFAULT_FISH_VOICE = '5161d41404314212af1254556477c17d'
export const FISH_TTS_URL = `https://${'api.fish.audio'}/v1/tts`
export const GEMINI_TTS_URL = `https://${'generativelanguage.googleapis.com'}/v1beta/models/${TTS_MODEL}:streamGenerateContent?alt=sse`

/** The speech settings the admin saves. `engine` and `tts` pick Fish; the rest pick voice and language. */
export type SpeechSettings = {
  readonly geminiKey?: string
  readonly fishKey?: string
  /** The Live engine: `hybrid` is the one that can use Fish. */
  readonly engine?: string
  /** `fish` or a Gemini TTS setting. */
  readonly tts?: string
  readonly fishVoice?: string
  readonly fishModel?: string
  /** The Gemini voice name. A name with `-` is a preset id such as ja-jp-tutor-1; otherwise a classic name such as Kore. */
  readonly voice?: string
  /** The language code, such as ja-JP. */
  readonly language?: string
  /** A 16 kHz mono WAV clip, for a reply that answers speech. Sent before the text part. */
  readonly audio?: Uint8Array
}

/** The JSON body for one Fish Audio request: 24 kHz 16-bit mono PCM out. */
export const fishBody = (text: string, voice: string): Record<string, unknown> => ({
  text,
  reference_id: voice,
  format: 'pcm',
  sample_rate: TTS_SAMPLE_RATE,
  latency: 'balanced',
})

/**
 * The Gemini voice config for a saved voice name: preset IDs such as
 * ja-jp-tutor-1 go in `voice`, classic names such as Kore in `prebuiltVoiceConfig`.
 */
export const voiceConfig = (name: string): Record<string, unknown> =>
  name.includes('-') ? { voice: name } : { prebuiltVoiceConfig: { voiceName: name } }

/** The request body for one Gemini TTS call. */
export const geminiTtsBody = (text: string, settings: SpeechSettings): Record<string, unknown> => {
  const speechConfig: Record<string, unknown> = {}
  if (settings.voice !== undefined && settings.voice !== '')
    speechConfig.voiceConfig = voiceConfig(settings.voice)
  if (settings.language !== undefined && settings.language !== '')
    speechConfig.languageCode = settings.language
  const parts: Array<Record<string, unknown>> = []
  if (settings.audio !== undefined && settings.audio.length > 0) {
    parts.push({ inlineData: { mimeType: 'audio/wav', data: base64(settings.audio) } })
  }
  parts.push({ text })
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig },
  }
}

/** Wraps 16-bit mono PCM in a WAV header. */
export const wavFile = (pcm: Uint8Array, rate: number): Uint8Array => {
  const out = new Uint8Array(44 + pcm.length)
  const view = new DataView(out.buffer)
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i)
  }
  write(0, 'RIFF')
  view.setUint32(4, 36 + pcm.length, true)
  write(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, pcm.length, true)
  out.set(pcm, 44)
  return out
}

/** Decodes base64 into bytes. */
export const fromBase64 = (data: string): Uint8Array => {
  const bin = globalThis.atob(data)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * The PCM bytes of a Gemini TTS stream: each `data:` line is one JSON reply,
 * and each reply's candidate parts carry inline base64 audio.
 */
export const ssePcm = (body: string): Uint8Array => {
  const chunks: Array<Uint8Array> = []
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice('data:'.length).trim()
    if (payload === '' || payload === '[DONE]') continue
    const parsed = Result.try(() => parseUnknown(payload))
    if (Result.isFailure(parsed)) continue
    const root = parsed.success
    const candidates =
      typeof root === 'object' &&
      root !== null &&
      'candidates' in root &&
      Array.isArray(root.candidates)
        ? root.candidates
        : []
    for (const candidate of candidates) {
      const content =
        typeof candidate === 'object' && candidate !== null && 'content' in candidate
          ? candidate.content
          : undefined
      const parts =
        typeof content === 'object' &&
        content !== null &&
        'parts' in content &&
        Array.isArray(content.parts)
          ? content.parts
          : []
      for (const part of parts) {
        const inline =
          typeof part === 'object' && part !== null && 'inlineData' in part
            ? part.inlineData
            : undefined
        const data =
          typeof inline === 'object' &&
          inline !== null &&
          'data' in inline &&
          typeof inline.data === 'string'
            ? inline.data
            : ''
        if (data !== '') chunks.push(fromBase64(data))
      }
    }
  }
  return concat(chunks)
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

/** Fish is used when the hybrid engine picked it and a Fish key is set. */
export const usesFish = (s: SpeechSettings): boolean =>
  s.engine === 'hybrid' && s.tts === 'fish' && (s.fishKey ?? '') !== ''

export class Speech extends Context.Service<
  Speech,
  {
    /**
     * Speaks text and returns a 24 kHz 16-bit mono WAV file. Fish Audio is
     * tried first when the hybrid engine uses it; a Fish failure falls back to
     * Gemini TTS. Fails with `NoSpeechKeyError` when no Gemini key is set, and
     * with `NoAudioError` when the service sent no audio.
     */
    readonly say: (
      settings: SpeechSettings,
      text: string,
    ) => Effect.Effect<Uint8Array, SpeechError | NoSpeechKeyError | NoAudioError>
  }
>()('monogatari/ai/Speech') {
  static readonly layer = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient

    const fish = Effect.fnUntraced(function* (
      key: string,
      voice: string,
      model: string,
      text: string,
    ) {
      const request = HttpClientRequest.post(FISH_TTS_URL).pipe(
        HttpClientRequest.setHeaders({
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          model,
        }),
        HttpClientRequest.bodyJsonUnsafe(fishBody(text, voice)),
      )
      const response = yield* client
        .execute(request)
        .pipe(
          Effect.mapError((e) => new SpeechError({ message: `fish: ${String(e.message ?? e)}` })),
        )
      const body = yield* response.arrayBuffer.pipe(
        Effect.mapError((e) => new SpeechError({ message: `fish: ${String(e.message ?? e)}` })),
      )
      const bytes = new Uint8Array(body)
      if (response.status !== 200) {
        const msg = new TextDecoder().decode(bytes.slice(0, 500)).trim()
        return yield* new SpeechError({ message: `fish: ${response.status}: ${msg}` })
      }
      return bytes
    })

    const gemini = Effect.fnUntraced(function* (
      key: string,
      settings: SpeechSettings,
      text: string,
    ) {
      const request = HttpClientRequest.post(
        `${GEMINI_TTS_URL}?key=${encodeURIComponent(key)}`,
      ).pipe(
        HttpClientRequest.setHeaders({ 'Content-Type': 'application/json' }),
        HttpClientRequest.bodyJsonUnsafe(geminiTtsBody(text, settings)),
      )
      const response = yield* client
        .execute(request)
        .pipe(
          Effect.mapError(
            (e) => new SpeechError({ message: `gemini tts: ${String(e.message ?? e)}` }),
          ),
        )
      const body = yield* response.text.pipe(
        Effect.mapError(
          (e) => new SpeechError({ message: `gemini tts: ${String(e.message ?? e)}` }),
        ),
      )
      if (response.status !== 200) {
        return yield* new SpeechError({
          message: `gemini tts: ${response.status}: ${body.slice(0, 300)}`,
        })
      }
      return ssePcm(body)
    })

    const say: Speech['Service']['say'] = Effect.fn('Speech.say')(function* (settings, text) {
      if (usesFish(settings)) {
        const key = settings.fishKey ?? ''
        const voice =
          settings.fishVoice !== undefined && settings.fishVoice !== ''
            ? settings.fishVoice
            : DEFAULT_FISH_VOICE
        const model =
          settings.fishModel !== undefined && settings.fishModel !== ''
            ? settings.fishModel
            : 's3-pro'
        const pcm = yield* fish(key, voice, model, text).pipe(Effect.result)
        if (Result.isSuccess(pcm)) {
          if (pcm.success.length > 0) return wavFile(pcm.success, TTS_SAMPLE_RATE)
        } else {
          yield* Effect.logWarning(`fish speech failed, using Gemini TTS: ${pcm.failure.message}`)
        }
      }
      const geminiKey = settings.geminiKey ?? ''
      if (geminiKey === '') return yield* new NoSpeechKeyError({ message: 'no Gemini key' })
      const pcm = yield* gemini(geminiKey, settings, text)
      if (pcm.length === 0) return yield* new NoAudioError({ message: 'no audio' })
      return wavFile(pcm, TTS_SAMPLE_RATE)
    })

    return Speech.of({ say })
  }).pipe(Effect.withSpan('Speech.layer'))
}

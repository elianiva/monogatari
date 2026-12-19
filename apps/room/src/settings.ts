import type { SpeechSettings, WriterSettings } from '@monogatari/ai'
import { Result, Schema } from 'effect'

/**
 * The admin's keys as the table's jobs use them, built from the `settings`
 * rows the way the Go server's `Settings` and `writerKeys` built them.
 */
export type RoomSettings = Readonly<{
  writer: WriterSettings
  /** The Gemini key the pronunciation judge uses. */
  geminiKey: string
  speech: SpeechSettings
}>

/** The Go store's defaults for the keys the table reads. */
const DEFAULT_VOICE = 'Aoede'

/** The Live knobs the table reads from the `live` JSON. A bad value keeps the defaults. */
const Live = Schema.fromJsonString(
  Schema.Struct({
    engine: Schema.optionalKey(Schema.String),
    tts: Schema.optionalKey(Schema.String),
    fishVoice: Schema.optionalKey(Schema.String),
    fishModel: Schema.optionalKey(Schema.String),
    language: Schema.optionalKey(Schema.String),
  }),
)

/** Splits `provider:model` at the first colon, like Go's `strings.Cut`. */
const cut = (s: string): readonly [string, string] => {
  const i = s.indexOf(':')
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)]
}

export const roomSettings = (rows: Readonly<Record<string, string>>): RoomSettings => {
  const get = (key: string): string => rows[key] ?? ''
  const [provider, model] = cut(get('story_model'))
  const decoded = Schema.decodeResult(Live)(get('live'))
  const live = Result.isSuccess(decoded) ? decoded.success : {}
  return {
    writer: {
      openRouter: get('openrouter_key'),
      gemini: get('gemini_key'),
      openCode: get('opencode_key'),
      subq: get('subq_key'),
      token: get('proxy_token'),
      baseUrl: get('proxy_url'),
      provider,
      model,
    },
    geminiKey: get('gemini_key'),
    speech: {
      geminiKey: get('gemini_key'),
      fishKey: get('fish_key'),
      voice: rows['voice'] ?? DEFAULT_VOICE,
      engine: live.engine ?? '',
      tts: live.tts ?? '',
      fishVoice: live.fishVoice ?? '',
      fishModel: live.fishModel ?? '',
      language: live.language ?? '',
    },
  }
}

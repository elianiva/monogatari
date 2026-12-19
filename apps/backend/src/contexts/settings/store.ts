import { Context, type Effect } from 'effect'

export type SpeechEngine = 'gemini-tts' | 'fish'
export type FishModel = 's3-pro' | 's3-pro-free'

/** The saved settings, secrets included. Never sent to the browser as is. */
export type Settings = Readonly<{
  geminiKey: string
  fishKey: string
  speechEngine: SpeechEngine
  geminiVoice: string
  fishVoice: string
  fishModel: FishModel
  passphrase: string
  openRouterKey: string
  openCodeKey: string
  subQKey: string
  proxyToken: string
  proxyUrl: string
  storyModel: string
}>

/** A settings edit. A blank secret field keeps the saved secret. */
export type SettingsEdit = Readonly<{
  geminiKey: string
  fishKey: string
  speechEngine: SpeechEngine
  geminiVoice: string
  fishVoice: string
  fishModel: FishModel
  passphrase: string
  openRouterKey: string
  openCodeKey: string
  subQKey: string
  proxyToken: string
  proxyUrl: string
  storyModel: string
}>

/** Why a settings store operation failed. */
export type SettingsStoreError = Readonly<{ message: string }>

/** The settings context's view of the durable store. */
export class SettingsStore extends Context.Service<
  SettingsStore,
  Readonly<{
    settingsGet: Effect.Effect<Settings, SettingsStoreError>
    settingsSave: (edit: SettingsEdit) => Effect.Effect<Settings, SettingsStoreError>
  }>
>()('monogatari/backend/SettingsStore') {}

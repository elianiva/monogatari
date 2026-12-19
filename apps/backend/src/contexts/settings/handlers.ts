import * as Effect from 'effect/Effect'
import {
  ApiError,
  SettingsRpc,
  ViewerService,
  VoicesRpc,
  type Settings as WireSettings,
} from '@monogatari/rpc'
import { SettingsStore, type Settings } from './store.ts'
import { FISH_VOICES, GEMINI_VOICES } from './voices.ts'

/**
 * Turns saved settings into what the browser sees. Secret values stay on the
 * server: the browser learns only whether each one is set.
 */
export const toWireSettings = (settings: Settings): WireSettings => ({
  geminiKeySet: settings.geminiKey !== '',
  fishKeySet: settings.fishKey !== '',
  speechEngine: settings.speechEngine,
  geminiVoice: settings.geminiVoice,
  fishVoice: settings.fishVoice,
  fishModel: settings.fishModel === 's3-pro-free' ? 's3-pro-free' : 's3-pro',
  passphrase: settings.passphrase,
  openRouterKeySet: settings.openRouterKey !== '',
  openCodeKeySet: settings.openCodeKey !== '',
  subQKeySet: settings.subQKey !== '',
  proxyTokenSet: settings.proxyToken !== '',
  proxyUrl: settings.proxyUrl,
  storyModel: settings.storyModel,
})

const denied = () => new ApiError({ message: 'Admins only.' })

/** Settings RPCs. The admin only. */
export const SettingsHandlers = SettingsRpc.toLayer(
  Effect.gen(function* () {
    const store = yield* SettingsStore

    return SettingsRpc.of({
      settingsGet: Effect.fn('Settings.settingsGet')(function* () {
        const viewer = yield* ViewerService
        if (!viewer.admin) return yield* denied()
        const settings = yield* store.settingsGet.pipe(
          Effect.mapError((error) => new ApiError({ message: error.message })),
        )
        return toWireSettings(settings)
      }),

      settingsSave: Effect.fn('Settings.settingsSave')(function* (input) {
        const viewer = yield* ViewerService
        if (!viewer.admin) return yield* denied()
        const settings = yield* store
          .settingsSave(input)
          .pipe(Effect.mapError((error) => new ApiError({ message: error.message })))
        return toWireSettings(settings)
      }),
    })
  }),
)

/** The voice lists the settings form shows. Any signed-in viewer may read them. */
export const VoicesHandlers = VoicesRpc.toLayer(
  Effect.succeed(
    VoicesRpc.of({
      voicesList: () => Effect.succeed({ geminiVoices: GEMINI_VOICES, fishVoices: FISH_VOICES }),
    }),
  ),
)

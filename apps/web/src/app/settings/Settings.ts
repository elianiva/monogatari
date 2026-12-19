import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { SettingsInput } from '@monogatari/rpc'
import { GetSettings, GetVoices, WebRpc, WireSettings } from '../queries.ts'
import { styles } from '../styles.ts'

export const SettingsMessage = UiSchema.TaggedEnum({
  UpdatedField: { field: Schema.String, value: Schema.String },
  SubmittedForm: {},
  Saved: { settings: WireSettings },
  FailedSave: { message: Schema.String },
  Loaded: { settings: WireSettings },
})

export const SettingsEvents = UiSchema.TaggedEnum({
  Saved: {},
})

/** `settingsSave`: the admin only. A blank secret field keeps the saved secret. */
export class SaveSettings extends Command.Service<SaveSettings>()('web/SaveSettings', {
  args: { settings: SettingsInput },
  success: SettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* WebRpc
      return ({ settings }) =>
        rpc.settingsSave(settings).pipe(
          Effect.match({
            onSuccess: (saved) =>
              Schema.is(WireSettings)(saved)
                ? SettingsMessage.Saved({ settings: saved })
                : SettingsMessage.FailedSave({ message: 'Could not save the settings.' }),
            onFailure: (error) => SettingsMessage.FailedSave({ message: error.message }),
          }),
        )
    }),
  )
}

const Form = Schema.Struct({
  geminiKey: Schema.String,
  fishKey: Schema.String,
  speechEngine: Schema.Literals(['gemini-tts', 'fish']),
  geminiVoice: Schema.String,
  fishVoice: Schema.String,
  fishModel: Schema.Literals(['s3-pro', 's3-pro-free']),
  passphrase: Schema.String,
  openRouterKey: Schema.String,
  openCodeKey: Schema.String,
  subQKey: Schema.String,
  proxyToken: Schema.String,
  proxyUrl: Schema.String,
  storyModel: Schema.String,
})

const SET_FIELDS: Readonly<Record<string, keyof WireSettings>> = {
  geminiKey: 'geminiKeySet',
  fishKey: 'fishKeySet',
  openRouterKey: 'openRouterKeySet',
  openCodeKey: 'openCodeKeySet',
  subQKey: 'subQKeySet',
  proxyToken: 'proxyTokenSet',
}

/** Whether a secret field already has a saved value; the browser only learns that flag. */
const isSet = (saved: WireSettings, key: string): boolean => {
  const flag = SET_FIELDS[key]
  return flag === undefined ? false : saved[flag] === true
}

const Field = Schema.Literals([
  'geminiKey',
  'fishKey',
  'speechEngine',
  'geminiVoice',
  'fishVoice',
  'fishModel',
  'passphrase',
  'openRouterKey',
  'openCodeKey',
  'subQKey',
  'proxyToken',
  'proxyUrl',
  'storyModel',
])

export const SettingsPage = Html.component({
  name: 'Settings',
  props: Schema.Struct({}),
  model: Schema.Struct({
    form: Form,
    saved: WireSettings,
    error: Schema.String,
  }),
  message: SettingsMessage,
  events: SettingsEvents,
  queries: {
    settings: { query: GetSettings, args: () => ({}) },
    voices: { query: GetVoices, args: () => ({}) },
  },
}).make({
  init: () => ({
    form: {
      geminiKey: '',
      fishKey: '',
      speechEngine: 'gemini-tts',
      geminiVoice: 'Aoede',
      fishVoice: '',
      fishModel: 's3-pro',
      passphrase: '',
      openRouterKey: '',
      openCodeKey: '',
      subQKey: '',
      proxyToken: '',
      proxyUrl: '',
      storyModel: '',
    },
    saved: {
      geminiKeySet: false,
      fishKeySet: false,
      speechEngine: 'gemini-tts',
      geminiVoice: 'Aoede',
      fishVoice: '',
      fishModel: 's3-pro',
      passphrase: '',
      openRouterKeySet: false,
      openCodeKeySet: false,
      subQKeySet: false,
      proxyTokenSet: false,
      proxyUrl: '',
      storyModel: '',
    },
    error: '',
  }),
  update: {
    UpdatedField: ($, { field, value }) =>
      $.evolve({ form: (form) => ({ ...form, [field]: value }), error: '' }),
    SubmittedForm: ($) =>
      $.evolve({ error: '' }).run(SaveSettings.make({ settings: $.model.form })),
    Saved: ($, { settings }) => $.evolve({ saved: settings, error: '' }),
    FailedSave: ($, { message }) => $.evolve({ error: message }),
    Loaded: ($, { settings }) => $.evolve({ saved: settings }),
  },
  view: (h, model) =>
    h.main.class(styles.page, styles.narrow).children(
      h.h1.children(h.span.class(styles.kana).children('せってい'), 'Settings'),
      AsyncResult.match(h.queries.settings, {
        onInitial: () => h.p('Loading…'),
        onFailure: () => h.p.attr('role', 'alert').children('Could not load the settings.'),
        onSuccess: () => {
          const saved = model.saved
          const field = (
            label: string,
            key: typeof Field.Type,
            kind: 'text' | 'password' = 'text',
          ) =>
            h.label.class(styles.field).children(
              h.span.class(styles.label).children(label),
              h.input
                .attr('type', kind)
                .attr('autocomplete', 'off')
                .attr('placeholder', kind === 'password' && isSet(saved, key) ? 'Saved' : '')
                .class(
                  styles.input,
                  kind === 'text' && (key === 'proxyUrl' || key === 'storyModel')
                    ? styles.mono
                    : '',
                )
                .value(model.form[key])
                .on('input', ({ value }) => SettingsMessage.UpdatedField({ field: key, value })),
            )
          const select = (
            label: string,
            key: typeof Field.Type,
            options: ReadonlyArray<readonly [string, string]>,
          ) =>
            h.label.class(styles.field).children(
              h.span.class(styles.label).children(label),
              h.select
                .class(styles.select)
                .value(model.form[key])
                .on('change', ({ value }) => SettingsMessage.UpdatedField({ field: key, value }))
                .children(
                  options.map(([value, text]) => h.option.attr('value', value).children(text)),
                ),
            )
          return h.form
            .class(styles.steps)
            .on('submit', SettingsMessage.SubmittedForm())
            .children(
              h.details.class(styles.step).children(
                h.summary.children(
                  h.span.class(styles.stepNum).children('1'),
                  h.span.class(styles.stepTitle).children('Gemini'),
                  h.span
                    .class(saved.geminiKeySet ? styles.chipOk : styles.chipTodo)
                    .children(saved.geminiKeySet ? 'Ready' : 'Set up'),
                ),
                h.div.class(styles.stepBody).children(
                  field('API key', 'geminiKey', 'password'),
                  select('Speech engine', 'speechEngine', [
                    ['gemini-tts', 'Gemini TTS'],
                    ['fish', 'Fish Audio'],
                  ]),
                  model.form.speechEngine === 'fish'
                    ? [
                        field('Fish Audio API key', 'fishKey', 'password'),
                        select('Fish plan', 'fishModel', [
                          ['s3-pro', 'S3 Pro'],
                          ['s3-pro-free', 'S3 Pro Free'],
                        ]),
                      ]
                    : null,
                ),
              ),
              h.details.class(styles.step).children(
                h.summary.children(
                  h.span.class(styles.stepNum).children('2'),
                  h.span.class(styles.stepTitle).children('Voice'),
                ),
                h.div.class(styles.stepBody).children(
                  AsyncResult.match(h.queries.voices, {
                    onInitial: () => h.p('Loading voices…'),
                    onFailure: () =>
                      h.p.attr('role', 'alert').children('Could not load the voices.'),
                    onSuccess: ({ value }) =>
                      h.div.class(styles.voiceFields).children(
                        model.form.speechEngine === 'fish'
                          ? [
                              field('Fish voice', 'fishVoice'),
                              h.datalist
                                .attr('id', 'fish-voices')
                                .children(
                                  value.fishVoices.map((voice) =>
                                    h.option.attr('value', voice.id).children(voice.label),
                                  ),
                                ),
                            ]
                          : select(
                              'Voice',
                              'geminiVoice',
                              value.geminiVoices.map(
                                (voice) => [voice.id, `${voice.id} · ${voice.label}`] as const,
                              ),
                            ),
                      ),
                  }),
                ),
              ),
              h.details
                .class(styles.step)
                .children(
                  h.summary.children(
                    h.span.class(styles.stepNum).children('3'),
                    h.span.class(styles.stepTitle).children('Room'),
                    h.span
                      .class(saved.passphrase !== '' ? styles.chipOk : styles.chipTodo)
                      .children(saved.passphrase !== '' ? 'Locked' : 'Open'),
                  ),
                  h.div
                    .class(styles.stepBody)
                    .children(field('Passphrase for students', 'passphrase')),
                ),
              h.details
                .class(styles.step)
                .children(
                  h.summary.children(
                    h.span.class(styles.stepNum).children('4'),
                    h.span.class(styles.stepTitle).children('Stories and reading'),
                  ),
                  h.div
                    .class(styles.stepBody)
                    .children(
                      field('Model', 'storyModel'),
                      field('OpenRouter API key', 'openRouterKey', 'password'),
                      field('OpenCode Go API key', 'openCodeKey', 'password'),
                      field('SubQ API key', 'subQKey', 'password'),
                      h.div
                        .class(styles.row)
                        .children(
                          field('Proxy URL', 'proxyUrl'),
                          field('Proxy token', 'proxyToken', 'password'),
                        ),
                    ),
                ),
              model.error !== ''
                ? h.p.attr('role', 'alert').class(styles.formError).children(model.error)
                : null,
              h.div
                .class(styles.formFoot)
                .children(
                  h.button
                    .attr('type', 'submit')
                    .class(styles.btn, styles.btnPrimary)
                    .children('Save'),
                ),
            )
        },
      }),
    ),
})

export const Settings = SettingsPage.pipe(
  Component.provide(
    Layer.mergeAll(GetSettings.layer, SaveSettings.layer, GetVoices.layer).pipe(
      Layer.provide(WebRpc.layer),
    ),
  ),
)

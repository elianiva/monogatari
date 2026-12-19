import { Effect, Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { GetSession } from '../queries.ts'
import { SessionApi } from '../../platform/rpc.ts'
import { styles } from '../styles.ts'

export const LoginMessage = UiSchema.TaggedEnum({
  PickedRole: { mode: Schema.Literals(['guest', 'admin']) },
  ReturnedToPick: {},
  UpdatedName: { value: Schema.String },
  UpdatedReading: { value: Schema.String },
  UpdatedPassword: { value: Schema.String },
  UpdatedPass: { value: Schema.String },
  SubmittedForm: {},
  SucceededSignIn: {},
  FailedSignIn: { message: Schema.String },
})

export const LoginEvents = UiSchema.TaggedEnum({
  SignedIn: {},
})

const Step = Schema.Literals(['pick', 'guest', 'admin'])

/** `POST /api/session`: signs in and sets the session cookie. */
export class SignIn extends Command.Service<SignIn>()('web/SignIn', {
  args: {
    mode: Schema.Literals(['guest', 'admin']),
    name: Schema.String,
    reading: Schema.String,
    password: Schema.String,
    pass: Schema.String,
  },
  success: LoginMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const session = yield* SessionApi
      return ({ mode, name, reading, password, pass }) =>
        session.signIn({ mode, name, reading, password, pass }).pipe(
          Effect.match({
            onSuccess: (reply) =>
              reply.error !== undefined
                ? LoginMessage.FailedSignIn({ message: reply.error })
                : LoginMessage.SucceededSignIn(),
            onFailure: () => LoginMessage.FailedSignIn({ message: 'Could not reach the server.' }),
          }),
        )
    }),
  )
}

const LoginDef = Html.component({
  name: 'Login',
  props: Schema.Struct({}),
  model: Schema.Struct({
    step: Step,
    mode: Schema.Literals(['guest', 'admin']),
    name: Schema.String,
    reading: Schema.String,
    password: Schema.String,
    pass: Schema.String,
    error: Schema.String,
  }),
  message: LoginMessage,
  events: LoginEvents,
  queries: { session: { query: GetSession, args: () => ({}) } },
}).make({
  init: () => ({
    step: 'pick',
    mode: 'guest',
    name: '',
    reading: '',
    password: '',
    pass: '',
    error: '',
  }),
  update: {
    PickedRole: ($, { mode }) => $.evolve({ mode, step: mode, error: '' }),
    ReturnedToPick: ($) => $.evolve({ step: 'pick', error: '' }),
    UpdatedName: ($, { value }) => $.evolve({ name: value, error: '' }),
    UpdatedReading: ($, { value }) => $.evolve({ reading: value }),
    UpdatedPassword: ($, { value }) => $.evolve({ password: value, error: '' }),
    UpdatedPass: ($, { value }) => $.evolve({ pass: value, error: '' }),
    SubmittedForm: ($) =>
      $.evolve({ error: '' }).run(
        SignIn.make({
          mode: $.model.mode,
          name: $.model.name,
          reading: $.model.reading,
          password: $.model.password,
          pass: $.model.pass,
        }),
      ),
    SucceededSignIn: ($) => $.emit(LoginEvents.SignedIn()),
    FailedSignIn: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    const heading =
      model.step === 'pick'
        ? "Who's joining?"
        : model.step === 'guest'
          ? "What's your name?"
          : 'Password?'
    const canSubmit =
      model.step === 'guest'
        ? model.name.trim().length > 0
        : model.step === 'admin'
          ? model.password.length > 0
          : false
    return h.main.class(styles.login).children(
      h.form
        .class(styles.loginCard)
        .on('submit', LoginMessage.SubmittedForm())
        .children(
          h.div
            .class(styles.say)
            .children(
              h.span.class(styles.mark, styles.mascot).children('先'),
              h.div.class(styles.bubble).children(h.h1(heading)),
            ),
          model.step === 'pick'
            ? h.div.class(styles.choices).children(
                h.button
                  .attr('type', 'button')
                  .class(styles.choice, styles.tonePink)
                  .on('click', LoginMessage.PickedRole({ mode: 'guest' }))
                  .children(h.span.class(styles.choiceKanji).children('生徒'), h.span('Student')),
                h.button
                  .attr('type', 'button')
                  .class(styles.choice, styles.tonePurple)
                  .on('click', LoginMessage.PickedRole({ mode: 'admin' }))
                  .children(h.span.class(styles.choiceKanji).children('先生'), h.span('Admin')),
              )
            : null,
          model.step === 'guest'
            ? h.div.class(styles.qStep).children(
                h.input
                  .attr('id', 'name')
                  .attr('autocomplete', 'nickname')
                  .attr('placeholder', 'Budi')
                  .attr('aria-label', 'Name')
                  .class(styles.input, styles.bigInput)
                  .value(model.name)
                  .on('input', ({ value }) => LoginMessage.UpdatedName({ value })),
                model.name.trim().length > 0
                  ? h.div.class(styles.qStep).children(
                      h.label
                        .attr('for', 'reading')
                        .class(styles.qLabel)
                        .children('How do you say it?'),
                      h.input
                        .attr('id', 'reading')
                        .attr('lang', 'ja')
                        .attr('placeholder', 'ブディ')
                        .class(styles.input, styles.bigInput)
                        .value(model.reading)
                        .on('input', ({ value }) => LoginMessage.UpdatedReading({ value })),
                    )
                  : null,
              )
            : null,
          model.step === 'admin'
            ? h.div.class(styles.qStep).children(
                h.input
                  .attr('id', 'password')
                  .attr('type', 'password')
                  .attr('autocomplete', 'current-password')
                  .attr('aria-label', 'Password')
                  .class(styles.input, styles.bigInput)
                  .value(model.password)
                  .on('input', ({ value }) => LoginMessage.UpdatedPassword({ value })),
              )
            : null,
          model.error !== ''
            ? h.p.attr('role', 'alert').class(styles.formError).children(model.error)
            : null,
          model.step !== 'pick'
            ? h.div
                .class(styles.qFoot)
                .children(
                  h.button
                    .attr('type', 'button')
                    .class(styles.btn)
                    .on('click', LoginMessage.ReturnedToPick())
                    .children('Back'),
                  h.button
                    .attr('type', 'submit')
                    .class(styles.btn, styles.btnPrimary)
                    .disabled(!canSubmit)
                    .children("Let's go"),
                )
            : null,
        ),
    )
  },
})

export const Login = LoginDef.pipe(
  Component.provide(SignIn.layer.pipe(Layer.provide(SessionApi.layer))),
)

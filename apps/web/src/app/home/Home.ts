import { Effect, Layer, Schema } from 'effect'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { AppRoute } from '../routes.ts'
import { SessionApi } from '../../platform/rpc.ts'
import { styles, tones } from '../styles.ts'

export const HomeMessage = UiSchema.TaggedEnum({
  ClickedSignOut: {},
  SignedOut: {},
  FailedSignOut: {},
})

export const HomeEvents = UiSchema.TaggedEnum({ SignedOut: {} })

class SignOut extends Command.Service<SignOut>()('home/SignOut', {
  success: HomeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const session = yield* SessionApi
      return () =>
        session.signOut.pipe(
          Effect.as(HomeMessage.SignedOut()),
          Effect.catch(() => Effect.succeed(HomeMessage.FailedSignOut())),
        )
    }),
  )
}

const HomeDef = Html.component({
  name: 'Home',
  props: Schema.Struct({ name: Schema.String, admin: Schema.Boolean }),
  model: Schema.Struct({}),
  message: HomeMessage,
  events: HomeEvents,
}).make({
  init: () => ({}),
  update: {
    ClickedSignOut: ($) => $.run(SignOut.make()),
    SignedOut: ($) => $.emit(HomeEvents.SignedOut()),
    FailedSignOut: ($) => $.model,
  },
  head: () => [Head.title('Main menu')],
  view: (h) =>
    h.main.class(styles.home).children(
      h.nav
        .attr('aria-label', 'Main menu')
        .attr('data-admin', `${h.props.admin}`)
        .class(styles.bento)
        .children(
          h.div
            .class(styles.cell, styles.cellHi)
            .children(
              h.span.class(styles.mark, styles.mascot, styles.homeMascot).children('先'),
              h.h1.children(`Hi, ${h.props.name}!`),
              h.button
                .attr('type', 'button')
                .class(styles.btn, styles.btnSm, styles.btnGhost)
                .on('click', HomeMessage.ClickedSignOut())
                .children('Sign out'),
            ),
          h.a
            .attr('href', AppRoute.Room.href())
            .class(styles.cell, styles.cellBig, styles.cellRoom, tones[0] ?? '')
            .children(h.b.attr('lang', 'ja').children('部屋'), h.span.children('Room')),
          h.a
            .attr('href', AppRoute.Speak.href())
            .class(styles.cell, styles.cellSpeak, tones[5] ?? '')
            .children(h.b.attr('lang', 'ja').children('話す'), h.span.children('Speak')),
          h.props.admin
            ? [
                h.a
                  .attr('href', AppRoute.Students.href())
                  .class(styles.cell, styles.cellStudents, tones[1] ?? '')
                  .children(h.b.attr('lang', 'ja').children('生徒'), h.span.children('Students')),
                h.a
                  .attr('href', AppRoute.Settings.href())
                  .class(styles.cell, styles.cellSettings, tones[2] ?? '')
                  .children(h.b.attr('lang', 'ja').children('設定'), h.span.children('Settings')),
              ]
            : h.a
                .attr('href', AppRoute.Profile.href())
                .class(styles.cell, styles.cellProfile, tones[1] ?? '')
                .children(h.b.attr('lang', 'ja').children('私'), h.span.children('Profile')),
        ),
    ),
})

export const Home = HomeDef.pipe(
  Component.provide(SignOut.layer.pipe(Layer.provide(SessionApi.layer))),
)

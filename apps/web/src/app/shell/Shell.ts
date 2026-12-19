import { Effect, Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { AppRoute } from '../routes.ts'
import { SessionApi } from '../../platform/rpc.ts'
import { initials, styles, tones } from '../styles.ts'

/** Where the viewer is, for the top bar's label and the open page's tile. */
export const ShellPlace = Schema.Literals([
  'home',
  'profile',
  'students',
  'student',
  'settings',
  'room',
  'speak',
  'login',
])
export type ShellPlace = typeof ShellPlace.Type

export const ShellMessage = UiSchema.TaggedEnum({
  ToggledMenu: {},
  ClickedSignOut: {},
  SignedOut: {},
  FailedSignOut: {},
})

export const ShellEvents = UiSchema.TaggedEnum({
  SignedOut: {},
})

const LABELS: Readonly<Record<ShellPlace, string>> = {
  home: 'Main menu',
  profile: 'Profile',
  students: 'Students',
  student: 'Students',
  settings: 'Settings',
  room: 'Room',
  speak: 'Speak',
  login: '',
}

/** `DELETE /api/session`, then back to the sign-in page. */
export class SignOut extends Command.Service<SignOut>()('web/SignOut', {
  success: ShellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const session = yield* SessionApi
      return () =>
        session.signOut.pipe(
          Effect.as(ShellMessage.SignedOut()),
          Effect.orElseSucceed(() => ShellMessage.FailedSignOut()),
        )
    }),
  )
}

export const ShellDef = Html.component({
  name: 'Shell',
  props: Schema.Struct({
    viewer: Schema.Struct({
      userId: Schema.NullOr(Schema.Int),
      admin: Schema.Boolean,
      name: Schema.String,
      level: Schema.String,
    }),
    place: ShellPlace,
  }),
  model: Schema.Struct({ menu: Schema.Boolean }),
  message: ShellMessage,
  events: ShellEvents,
}).make({
  init: () => ({ menu: false }),
  update: {
    ToggledMenu: ($) => $.evolve({ menu: (open) => !open }),
    ClickedSignOut: ($) => $.run(SignOut.make()),
    SignedOut: ($) => $.set({ menu: false }).emit(ShellEvents.SignedOut()),
    FailedSignOut: ($) => $.evolve({ menu: false }),
  },
  view: (h, model) => {
    const viewer = h.props.viewer
    const place = h.props.place
    const here = (pages: ReadonlyArray<ShellPlace>) => pages.includes(place)
    const tile = (href: string, kanji: string, label: string, tone: string, active: boolean) =>
      h.a
        .attr('href', href)
        .class(styles.mmTile, tone, active && styles.mmHere)
        .children(h.b.attr('lang', 'ja').children(kanji), label)
    return h.header
      .attr('data-menu', model.menu ? 'open' : 'closed')
      .class(styles.bar)
      .children(
        h.div.class(styles.barIn).children(
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'Main menu')
            .attr('aria-expanded', model.menu ? 'true' : 'false')
            .class(styles.barMenu)
            .on('click', ShellMessage.ToggledMenu())
            .children(
              h.span.class(styles.mark, styles.barMark).children('先'),
              h.span(LABELS[place]),
              h.i.attr('aria-hidden', 'true').class(styles.burger),
            ),
          h.nav
            .attr('aria-label', 'Main menu')
            .class(styles.mainMenu, model.menu && styles.mainMenuOpen)
            .children(
              h.div.class(styles.mmWho).children(
                viewer.admin
                  ? h.span
                      .class(styles.mmMe)
                      .children(
                        h.span
                          .class(styles.avatar, styles.mmAvatar)
                          .children(initials(viewer.name)),
                        viewer.name,
                      )
                  : h.a
                      .attr('href', AppRoute.Profile.href())
                      .class(styles.mmMe, place === 'profile' && styles.mmMeHere)
                      .children(
                        h.span
                          .class(styles.avatar, styles.mmAvatar)
                          .children(initials(viewer.name)),
                        viewer.name,
                      ),
                h.span
                  .class(styles.mmActs)
                  .children(
                    h.a
                      .attr('href', AppRoute.Home.href())
                      .class(styles.btn, styles.btnSm, styles.btnGhost)
                      .children('Main menu'),
                    h.button
                      .attr('type', 'button')
                      .class(styles.btn, styles.btnSm, styles.btnGhost)
                      .on('click', ShellMessage.ClickedSignOut())
                      .children('Sign out'),
                  ),
              ),
              h.div
                .class(styles.mmGrid)
                .children(
                  tile(AppRoute.Room.href(), '部屋', 'Room', tones[0] ?? '', here(['room'])),
                  tile(AppRoute.Speak.href(), '話す', 'Speak', tones[5] ?? '', here(['speak'])),
                  viewer.admin
                    ? [
                        tile(
                          AppRoute.Students.href(),
                          '生徒',
                          'Students',
                          tones[1] ?? '',
                          here(['students', 'student']),
                        ),
                        tile(
                          AppRoute.Settings.href(),
                          '設定',
                          'Settings',
                          tones[2] ?? '',
                          here(['settings']),
                        ),
                      ]
                    : tile(
                        AppRoute.Profile.href(),
                        '私',
                        'Profile',
                        tones[1] ?? '',
                        here(['profile']),
                      ),
                ),
            ),
        ),
      )
  },
})

/** The Shell layer over the session API. */
export const Shell = ShellDef.pipe(
  Component.provide(SignOut.layer.pipe(Layer.provide(SessionApi.layer))),
)

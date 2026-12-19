import { Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Router, UiSchema } from 'effect/ui'
import { Html, HtmlHead } from 'effect/ui/html'
import { GetSession, WebRpc } from './queries.ts'
import { AppRoute } from './routes.ts'
import { Shell, ShellEvents, type ShellPlace } from './shell/Shell.ts'
import { Login, LoginEvents } from './login/Login.ts'
import { Home } from './home/Home.ts'
import { Profile, ProfileEvents } from './profile/Profile.ts'
import { Students, StudentsEvents } from './students/Students.ts'
import { Settings } from './settings/Settings.ts'
import { Room } from './room/Room.ts'
import { Speak } from './speak/Speak.ts'
import { styles } from './styles.ts'

const AppNavigation = Router.navigable(AppRoute)

export const MainMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  SignedIn: {},
  SignedOut: {},
  ProfileSaved: { name: Schema.String },
  StudentDeleted: {},
  OpenedStudent: { id: Schema.Int },
})

const shellPlace = (route: AppRoute): ShellPlace => {
  switch (route._tag) {
    case 'Home':
      return 'home'
    case 'Profile':
      return 'profile'
    case 'Students':
      return 'students'
    case 'Student':
      return 'student'
    case 'Settings':
      return 'settings'
    case 'Room':
      return 'room'
    case 'Speak':
      return 'speak'
    default:
      return 'login'
  }
}

const routeNeedsAdmin = (route: AppRoute): boolean =>
  route._tag === 'Students' || route._tag === 'Student' || route._tag === 'Settings'

const MainDef = Html.component({
  name: 'Main',
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: MainMessage,
  queries: {
    session: {
      query: GetSession,
      args: () => ({}),
      // Without a session, any page other than sign-in goes to the sign-in page.
      onChange: (result) => {
        const value = AsyncResult.value(result)
        if (Option.isNone(value) || value.value !== null) return undefined
        return MainMessage.SignedOut()
      },
    },
  },
}).make({
  init: ($) => ({ route: $.props.route }),
  update: ($, message) =>
    MainMessage.match(message, {
      ChangedRoute: ({ route }) => ({ route }),
      SignedIn: () => $.run(AppNavigation.Home.replace().pipe(Command.asNoop)),
      SignedOut: () => $.run(AppNavigation.Login.replace().pipe(Command.asNoop)),
      ProfileSaved: () => $.model,
      StudentDeleted: () => $.run(AppNavigation.Students.replace().pipe(Command.asNoop)),
      OpenedStudent: ({ id }) =>
        $.run(AppNavigation.Student.replace({ params: { id: String(id) } }).pipe(Command.asNoop)),
    }),
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => MainMessage.ChangedRoute({ route })),
  ],
  head: () => [Head.title('Sensei'), HtmlHead.lang('en')],
  view: (h, model) =>
    AsyncResult.match(h.queries.session, {
      onInitial: () => h.main.class(styles.page).children(h.p('Loading…')),
      onFailure: () =>
        h.main
          .class(styles.page)
          .children(h.p.attr('role', 'alert').children('Could not reach the server.')),
      onSuccess: ({ value: viewer }) => {
        const route = model.route
        if (route._tag === 'Login') {
          return viewer === null
            ? Login(h, {
                key: 'login',
                onEmit: {
                  SignedIn: () => MainMessage.SignedIn(),
                },
              })
            : h.main
                .class(styles.page)
                .children(
                  h.button
                    .attr('type', 'button')
                    .class(styles.btn, styles.btnPrimary)
                    .on('click', MainMessage.SignedIn())
                    .children('Main menu'),
                )
        }
        if (route._tag === 'NotFound') {
          return h.main.class(styles.page).children(h.h1('Page not found'))
        }
        if (viewer === null) {
          return h.main
            .class(styles.page)
            .children(
              h.h1('Sign in to continue.'),
              h.a
                .attr('href', AppRoute.Login.href())
                .class(styles.btn, styles.btnPrimary)
                .children('Sign in'),
            )
        }
        if (routeNeedsAdmin(route) && !viewer.admin) {
          return h.main.class(styles.page).children(h.h1('Admins only.'))
        }
        const place = shellPlace(route)
        const page = (() => {
          switch (route._tag) {
            case 'Home':
              return Home(h, {
                key: 'home',
                props: { name: viewer.name, admin: viewer.admin },
                onEmit: { SignedOut: () => MainMessage.SignedOut() },
              })
            case 'Profile':
              return Profile(h, {
                key: 'profile',
                props: { admin: viewer.admin },
                onEmit: {
                  Saved: (event) => MainMessage.ProfileSaved({ name: event.name }),
                  Deleted: () => MainMessage.ProfileSaved({ name: viewer.name }),
                },
              })
            case 'Student':
              return Profile(h, {
                key: `student-${route.params.id}`,
                props: { id: Number(route.params.id), admin: true },
                onEmit: {
                  Saved: (event) => MainMessage.ProfileSaved({ name: event.name }),
                  Deleted: () => MainMessage.StudentDeleted(),
                },
              })
            case 'Students':
              return Students(h, {
                key: 'students',
                onEmit: {
                  OpenStudent: (event) => MainMessage.OpenedStudent({ id: event.id }),
                },
              })
            case 'Settings':
              return Settings(h, { key: 'settings' })
            case 'Room':
              return Room(h, { key: 'room' })
            case 'Speak':
              return Speak(h, { key: 'speak' })
            default:
              return null
          }
        })()
        return h.div.class(styles.shell).children(
          Shell(h, {
            key: 'shell',
            props: { viewer, place },
            onEmit: {
              SignedOut: () => MainMessage.SignedOut(),
            },
          }),
          page,
        )
      },
    }),
})

const sessionLayer = GetSession.layer.pipe(Layer.provide(WebRpc.layer))
const mainServices = Layer.mergeAll(sessionLayer, WebRpc.layer)

export const Main = MainDef.pipe(Component.provide(mainServices))

export { LoginEvents, ShellEvents, ProfileEvents, StudentsEvents }

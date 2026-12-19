import { Schema } from 'effect'
import { Route } from 'effect/ui'

/**
 * The app's routes. Pages print links with `AppRoute.<Tag>.href(...)`, and
 * the root picks the page with `AppRoute.match`.
 */
export const AppRoute = Route.union({
  Login: Route.make('/login'),
  Home: Route.make('/'),
  Profile: Route.make('/profile'),
  Students: Route.make('/students'),
  Student: Route.make('/students/:id', { params: { id: Schema.String } }),
  Settings: Route.make('/settings'),
  Room: Route.make('/room'),
  Speak: Route.make('/speak'),
  NotFound: Route.make('/*'),
})

export type AppRoute = typeof AppRoute.Type

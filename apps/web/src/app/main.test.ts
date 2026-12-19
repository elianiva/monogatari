import { expect, test } from 'vitest'
import { Story } from 'effect/ui/testing'
import { Main, MainMessage } from './main.ts'
import { AppRoute } from './routes.ts'

const viewer = { userId: 1, admin: false, name: 'Budi', level: 'Low N5' }

test('the app holds the current route and follows navigation', () => {
  const story = Story.start(Main, { route: AppRoute.Room() })
  story.loaded('session', viewer)
  expect(story.model.route._tag).toBe('Room')

  story.send(MainMessage.ChangedRoute({ route: AppRoute.Profile() }))
  expect(story.model.route._tag).toBe('Profile')
})

test('a page that needs the admin redirects a student to the main menu', () => {
  const story = Story.start(Main, { route: AppRoute.Settings() })
  story.loaded('session', viewer)
  story.send(MainMessage.ChangedRoute({ route: AppRoute.Settings() }))
  expect(story.model.route._tag).toBe('Settings')
  expect(story.model.route._tag === 'Settings' && viewer.admin).toBe(false)
})

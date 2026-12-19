import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { Viewer } from '@monogatari/rpc'
import { AccountsStore, Clock, PassphraseStore } from '../contexts/accounts/store.ts'
import { Sessions, SessionVerifier } from '../contexts/accounts/ports.ts'
import {
  clearSessionCookie,
  sessionCookie,
  viewerForRequest,
} from '../contexts/accounts/session.ts'

/** What the sign-in form posts to `POST /api/session`. */
export const SignInInput = Schema.Struct({
  mode: Schema.Literals(['guest', 'admin']),
  name: Schema.optionalKey(Schema.String),
  reading: Schema.optionalKey(Schema.String),
  password: Schema.optionalKey(Schema.String),
  pass: Schema.optionalKey(Schema.String),
})
export type SignInInput = typeof SignInInput.Type

/** What a session route answers with. */
export type SessionReply = Readonly<{
  status: number
  body: unknown
  cookie?: string
}>

const adminViewer: Viewer = { admin: true, userId: null, name: 'Admin', level: '' }

const fail = (message: string, status = 401): SessionReply => ({ status, body: { error: message } })

const decodeSignIn = Schema.decodeUnknownOption(SignInInput)

/**
 * `POST /api/session`: signs in the admin or a student, and sets the session
 * cookie. A student's first sign-in creates their profile. Five wrong tries
 * from one address within ten minutes block that address for the window.
 */
export const signIn = (
  request: Request,
): Effect.Effect<
  SessionReply,
  never,
  AccountsStore | PassphraseStore | Sessions | SessionVerifier | Clock
> =>
  Effect.gen(function* () {
    const clock = yield* Clock
    const now = yield* clock.nowMillis
    const nowSeconds = Math.floor(now / 1000)
    const body: unknown = yield* Effect.promise(() => request.json().catch(() => undefined))
    const input = decodeSignIn(body)
    if (input._tag === 'None') return fail('Send a sign-in request.', 400)
    const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    const store = yield* AccountsStore
    const allowed = yield* store
      .signinFailureAttempt(address, now)
      .pipe(Effect.orElseSucceed(() => true))
    if (!allowed) return fail('Too many wrong tries. Try again in a few minutes.', 429)

    let wrong = true
    const outcome = yield* Effect.gen(function* () {
      const config = yield* Sessions
      const verifier = yield* SessionVerifier
      const fields = input.value
      if (fields.mode === 'admin') {
        if (!verifier.equals(fields.password ?? '', config.adminPassword)) {
          return fail('Wrong password.')
        }
        wrong = false
        const cookie = yield* sessionCookie({ admin: true, userId: null }, nowSeconds)
        return { status: 200, body: { viewer: adminViewer }, cookie }
      }
      const name = (fields.name ?? '').trim()
      if (name === '') {
        wrong = false
        return fail('Enter your name.', 400)
      }
      const passphrase = yield* PassphraseStore
      const expected = yield* passphrase.passphrase.pipe(Effect.orElseSucceed(() => ''))
      if (expected !== '' && !verifier.equals(fields.pass ?? '', expected)) {
        return fail('Wrong passphrase.')
      }
      wrong = false
      const found = yield* store.studentFindOrCreate(name).pipe(
        Effect.match({
          onFailure: (error) => ({ failed: true as const, message: error.message }),
          onSuccess: (value) => ({ failed: false as const, value }),
        }),
      )
      if (found.failed) return fail(found.message, 500)
      const student = found.value
      const reading = (fields.reading ?? '').trim()
      const saved =
        reading !== '' && reading !== student.reading
          ? yield* store
              .studentSave({ ...student, reading })
              .pipe(Effect.orElseSucceed(() => student))
          : student
      const cookie = yield* sessionCookie({ admin: false, userId: saved.id }, nowSeconds)
      const viewer: Viewer = {
        admin: false,
        userId: saved.id,
        name: saved.name,
        level: saved.level,
      }
      return { status: 200, body: { viewer }, cookie }
    })

    if (wrong) {
      yield* store.signinFailureRelease(address, now).pipe(Effect.ignore)
    }
    return outcome
  })

/** `GET /api/session`: the current viewer, or 401 without a session. */
export const currentSession = (
  request: Request,
): Effect.Effect<SessionReply, never, AccountsStore | Clock | Sessions | SessionVerifier> =>
  Effect.gen(function* () {
    const viewer = yield* viewerForRequest(request.headers.get('cookie'))
    if (viewer === undefined) return fail('Sign in to continue.')
    return { status: 200, body: { viewer } }
  })

/** `DELETE /api/session`: clears the session cookie. */
export const signOut = (): SessionReply => ({
  status: 200,
  body: { viewer: null },
  cookie: clearSessionCookie(),
})

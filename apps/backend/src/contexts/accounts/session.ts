import * as Effect from 'effect/Effect'
import type { Viewer } from '@monogatari/rpc'
import { AccountsStore, Clock } from './store.ts'
import { Sessions, SessionVerifier } from './ports.ts'

/** The session cookie name, as the Go server used. */
export const COOKIE_NAME = 'sensei'

/** How long a session cookie stays valid. */
export const SESSION_LIFETIME_SECONDS = 30 * 24 * 60 * 60

/** A verified session: the admin, or a student with a profile id. */
export type Session = Readonly<{ admin: boolean; userId: number | null }>

/** A session cookie split into the signed body, its signature, and the session it names. */
export type ParsedSessionCookie = Readonly<{ body: string; signature: string; session: Session }>

/**
 * Reads the session cookie from a `Cookie` header into its signed body, its
 * signature, and the session it names. An expired or malformed cookie gives
 * `undefined`. The signature is checked against the session secret.
 */
export const readSession = (
  cookieHeader: string | null,
  nowSeconds: number,
): Effect.Effect<Session | undefined, never, Sessions | AccountsStore | SessionVerifier> =>
  Effect.gen(function* () {
    const parsed = parseSessionCookie(cookieHeader, nowSeconds)
    if (parsed === undefined) return undefined
    const verifier = yield* SessionVerifier
    const config = yield* Sessions
    const expected = yield* verifier.sign(config.sessionSecret, parsed.body)
    if (expected === undefined || !verifier.equals(parsed.signature, expected)) return undefined
    if (parsed.session.admin) return parsed.session
    const store = yield* AccountsStore
    const student = yield* store
      .studentById(parsed.session.userId ?? 0)
      .pipe(Effect.orElseSucceed(() => undefined))
    if (student === undefined) return undefined
    return parsed.session
  })

/** Splits a `Cookie` header into the unsigned session, or `undefined` when malformed or expired. */
export const parseSessionCookie = (
  header: string | null,
  nowSeconds: number,
): ParsedSessionCookie | undefined => {
  if (header === null) return undefined
  let value: string | undefined
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === COOKIE_NAME) value = rest.join('=')
  }
  if (value === undefined) return undefined
  const dot = value.lastIndexOf('.')
  if (dot <= 0) return undefined
  const body = value.slice(0, dot)
  const signature = value.slice(dot + 1)
  const parts = body.split(':')
  if (parts.length !== 3) return undefined
  const role = parts[0]
  const userId = Number.parseInt(parts[1] ?? '', 10)
  const expires = Number.parseInt(parts[2] ?? '', 10)
  if (!Number.isFinite(userId) || !Number.isFinite(expires) || nowSeconds > expires)
    return undefined
  if (role !== 'admin' && role !== 'guest') return undefined
  return {
    body,
    signature,
    session: role === 'admin' ? { admin: true, userId: null } : { admin: false, userId },
  }
}

/** Signs a session into `<role>:<userId>:<expires>.<signature>`. */
export const signSession = (
  session: Session,
  nowSeconds: number,
): Effect.Effect<string, never, Sessions | SessionVerifier> =>
  Effect.gen(function* () {
    const config = yield* Sessions
    const verifier = yield* SessionVerifier
    const value = `${session.admin ? 'admin' : 'guest'}:${session.userId ?? 0}:${nowSeconds + SESSION_LIFETIME_SECONDS}`
    const signature = (yield* verifier.sign(config.sessionSecret, value)) ?? ''
    return `${value}.${signature}`
  })

/** The `Set-Cookie` header value for a new signed session. */
export const sessionCookie = (
  session: Session,
  nowSeconds: number,
): Effect.Effect<string, never, Sessions | SessionVerifier> =>
  Effect.map(signSession(session, nowSeconds), (value) => {
    const maxAge = SESSION_LIFETIME_SECONDS
    return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`
  })

/** The `Set-Cookie` header value that clears the session. */
export const clearSessionCookie = (): string => `${COOKIE_NAME}=; Path=/; Max-Age=0`

/** The viewer a session cookie names, or `undefined` without a valid session. */
export const viewerForCookie = (
  cookie: string | null,
  nowMillis: number,
): Effect.Effect<Viewer | undefined, never, AccountsStore | Sessions | SessionVerifier> =>
  Effect.gen(function* () {
    const session = yield* readSession(cookie, Math.floor(nowMillis / 1000))
    if (session === undefined) return undefined
    if (session.admin) return { admin: true, userId: null, name: 'Admin', level: '' }
    const store = yield* AccountsStore
    const student =
      session.userId === null
        ? undefined
        : yield* store.studentById(session.userId).pipe(Effect.orElseSucceed(() => undefined))
    if (student === undefined) return undefined
    return { admin: false, userId: student.id, name: student.name, level: student.level }
  })

/** The signed-in viewer for a request, or `undefined` without a valid session. */
export const viewerForRequest = (
  cookie: string | null,
): Effect.Effect<Viewer | undefined, never, AccountsStore | Clock | Sessions | SessionVerifier> =>
  Effect.gen(function* () {
    const clock = yield* Clock
    const now = yield* clock.nowMillis
    return yield* viewerForCookie(cookie, now)
  })

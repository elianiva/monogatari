import { Effect, Layer } from 'effect'
import * as HttpRouter from 'effect/http/HttpRouter'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import { RpcSerialization, RpcServer } from 'effect/rpc'
import { Api, Authenticated, RPC_PATH, SESSION_PATH } from '@monogatari/rpc'
import { SessionVerifierLive } from './platform/session.ts'
import { d1Sql, type D1Like } from './platform/d1.ts'
import { Sql } from '@monogatari/store/Sql'
import { AccountsStore, Clock, PassphraseStore } from './contexts/accounts/store.ts'
import { Sessions, SessionVerifier } from './contexts/accounts/ports.ts'
import { ProfileStore, type ProfileStoreError } from './contexts/profile/store.ts'
import { SettingsStore, type Settings } from './contexts/settings/store.ts'
import type { StoreError } from '@monogatari/store/Sql'
import { ViewerLive } from './contexts/accounts/middleware.ts'
import { SystemHandlers } from './contexts/system/handlers.ts'
import { SessionHandlers } from './contexts/accounts/handlers.ts'
import { ProfileHandlers } from './contexts/profile/handlers.ts'
import { SettingsHandlers, VoicesHandlers } from './contexts/settings/handlers.ts'
import { currentSession, signIn, signOut, type SessionReply } from './routes/session.ts'
import * as queries from '@monogatari/store/queries'

/**
 * The bindings the stack gives the API Worker. Sentry is optional: without a
 * DSN the SDK stays off and the Worker still serves the contract.
 */
export type Env = Readonly<{
  /** Students, settings, and notes. */
  DB: D1Database
  /** Forwards Room WebSocket upgrades to the Room Worker. */
  ROOM: Fetcher
  /** The admin's sign-in password. */
  ADMIN_PASSWORD: string
  /** The HMAC key that signs the session cookie. */
  SESSION_SECRET: string
  SENTRY_DSN?: string
  SENTRY_RELEASE?: string
}>

/** The real clock. Tests replace it with a fixed one. */
export const ClockLive = Layer.succeed(Clock, {
  nowMillis: Effect.clockWith((clock) => clock.currentTimeMillis).pipe(Effect.orDie),
})

/** The store services over one D1 binding. */
export const storesFor = (db: D1Like) => {
  const sql = d1Sql(db)
  const accounts: AccountsStore['Service'] = {
    studentByName: (name) => queries.studentByName(name).pipe(Effect.provideService(Sql, sql)),
    studentFindOrCreate: (name) =>
      queries.studentFindOrCreate(name).pipe(Effect.provideService(Sql, sql)),
    studentById: (id) => queries.studentById(id).pipe(Effect.provideService(Sql, sql)),
    studentSave: (edit) => queries.studentSave(edit).pipe(Effect.provideService(Sql, sql)),
    signinFailureAttempt: (address, now) =>
      queries.signinFailureAttempt(address, now).pipe(Effect.provideService(Sql, sql)),
    signinFailureRelease: (address, now) =>
      queries.signinFailureRelease(address, now).pipe(Effect.provideService(Sql, sql)),
  }
  const passphrase: PassphraseStore['Service'] = {
    passphrase: Effect.map(
      queries.settingsGet().pipe(Effect.provideService(Sql, sql)),
      (settings) => settings.passphrase,
    ),
  }
  const failure = (error: StoreError): ProfileStoreError => ({ message: error.message })
  const profile: ProfileStore['Service'] = {
    studentById: (id) =>
      queries.studentById(id).pipe(Effect.provideService(Sql, sql), Effect.mapError(failure)),
    studentSave: (edit) =>
      queries.studentSave(edit).pipe(Effect.provideService(Sql, sql), Effect.mapError(failure)),
    studentsList: queries
      .studentsList()
      .pipe(Effect.provideService(Sql, sql), Effect.mapError(failure)),
    studentFindOrCreate: (name) =>
      queries
        .studentFindOrCreate(name)
        .pipe(Effect.provideService(Sql, sql), Effect.mapError(failure)),
    studentDelete: (id) =>
      queries.studentDelete(id).pipe(Effect.provideService(Sql, sql), Effect.mapError(failure)),
    notesList: (userId, limit) =>
      queries
        .notesList(userId, limit)
        .pipe(Effect.provideService(Sql, sql), Effect.mapError(failure)),
  }
  const settings: SettingsStore['Service'] = {
    settingsGet: queries.settingsGet().pipe(
      Effect.provideService(Sql, sql),
      Effect.mapError(failure),
      Effect.map((settings): Settings => ({
        ...settings,
        fishModel: settings.fishModel === 's3-pro-free' ? 's3-pro-free' : 's3-pro',
      })),
    ),
    settingsSave: (edit) =>
      queries.settingsSave(edit).pipe(
        Effect.provideService(Sql, sql),
        Effect.mapError(failure),
        Effect.map((settings): Settings => ({
          ...settings,
          fishModel: settings.fishModel === 's3-pro-free' ? 's3-pro-free' : 's3-pro',
        })),
      ),
  }
  return Layer.mergeAll(
    Layer.succeed(Sql, sql),
    Layer.succeed(AccountsStore, accounts),
    Layer.succeed(PassphraseStore, passphrase),
    Layer.succeed(ProfileStore, profile),
    Layer.succeed(SettingsStore, settings),
  )
}

/** What a test or the Worker passes to build the API handler. */
export type HandlerInput = Readonly<{
  db: D1Like
  adminPassword: string
  sessionSecret: string
  clock?: typeof ClockLive
  /** Overrides the session middleware, for example with a fixed viewer. */
  authenticated?: Layer.Layer<Authenticated, never, ApiContext>
  system?: typeof SystemHandlers
  session?: typeof SessionHandlers
  profile?: typeof ProfileHandlers
  settings?: typeof SettingsHandlers
  voices?: typeof VoicesHandlers
}>

const reply = (input: SessionReply): HttpServerResponse.HttpServerResponse => {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  if (input.cookie !== undefined) headers.set('Set-Cookie', input.cookie)
  return HttpServerResponse.raw(JSON.stringify(input.body), { status: input.status, headers })
}

const badRequest = (): HttpServerResponse.HttpServerResponse =>
  reply({ status: 400, body: { error: 'Bad request.' } })

/** Runs a session route handler on the web `Request` behind `HttpServerRequest`. */
const fromRequest = Effect.fn('Api.sessionRoute')(function* (
  request: HttpServerRequest.HttpServerRequest,
  run: (
    web: Request,
  ) => Effect.Effect<
    SessionReply,
    never,
    AccountsStore | PassphraseStore | Sessions | SessionVerifier | Clock
  >,
) {
  const result = HttpServerRequest.toWebResult(request)
  if (result._tag === 'Failure') return badRequest()
  return reply(yield* run(result.success))
})

/** Every service the API Worker provides; used to build one layer per request. */
export type ApiContext =
  | Sql
  | AccountsStore
  | PassphraseStore
  | ProfileStore
  | SettingsStore
  | Sessions
  | SessionVerifier
  | Clock

/**
 * Composes the API Worker's surface: the RPC contract at `RPC_PATH`, and the
 * plain session routes at `SESSION_PATH` (sign-in sets the cookie, sign-out
 * clears it). Every RPC runs under the `Authenticated` middleware, which reads
 * the cookie and provides the viewer.
 */
export const handlerFor = (input: HandlerInput) => {
  const clock = input.clock ?? ClockLive
  const context = Layer.mergeAll(
    storesFor(input.db),
    Layer.succeed(Sessions, {
      adminPassword: input.adminPassword,
      sessionSecret: input.sessionSecret,
    }),
    SessionVerifierLive,
    clock,
  )
  const sessionRoutes = Layer.mergeAll(
    HttpRouter.add('POST', SESSION_PATH, (request) => fromRequest(request, signIn)),
    HttpRouter.add('GET', SESSION_PATH, (request) => fromRequest(request, currentSession)),
    HttpRouter.add('DELETE', SESSION_PATH, Effect.succeed(reply(signOut()))),
  )
  const handlers = Layer.mergeAll(
    input.system ?? SystemHandlers,
    input.session ?? SessionHandlers,
    input.profile ?? ProfileHandlers,
    input.settings ?? SettingsHandlers,
    input.voices ?? VoicesHandlers,
  )
  const authenticated = input.authenticated ?? ViewerLive
  const rpc = RpcServer.layerHttp({
    group: Api,
    path: RPC_PATH,
    protocol: 'http',
  }).pipe(
    Layer.provideMerge(handlers),
    Layer.provideMerge(authenticated),
    Layer.provideMerge(RpcSerialization.layerJson),
  )
  const app = Layer.mergeAll(rpc, sessionRoutes)

  // `HttpRouter.toWebHandler` needs a layer that provides nothing. The RPC
  // group's middleware adds `ViewerService` to the handler layer's type, but
  // only for handler bodies, which run after the context is provided.
  // `HttpRouter.toWebHandler` needs a layer that provides nothing. The RPC
  // group's middleware adds `ViewerService` to the handler layer's type, but
  // only for handler bodies, which run after the context is provided.
  // @effect-diagnostics unsafeEffectTypeAssertion:off
  // The cast only erases services that are already provided: the handler
  // bodies run with `context`, which `Layer.provideMerge` puts in the layer's
  // output, so `toWebHandler` receives a layer that provides everything.
  // @effect-diagnostics unsafeEffectTypeAssertion:off
  return HttpRouter.toWebHandler(
    Layer.provideMerge(app, context) as unknown as Layer.Layer<never, never, never>,
  )
}

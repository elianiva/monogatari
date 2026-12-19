import * as Sentry from '@sentry/cloudflare'
import { ROOM_PATH } from '@monogatari/rpc'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { ClockLive, handlerFor, storesFor, type Env } from './handler.ts'
import type { D1Like } from './platform/d1.ts'
import { Sessions } from './contexts/accounts/ports.ts'
import { SessionVerifierLive } from './platform/session.ts'
import { roomUpgrade } from './routes/room.ts'

export type { Env }

/** The worker entry's handlers, exported so tests can drive them with a fake env. */
export const handleRequest = (request: Request, env: Env): Promise<Response> =>
  new URL(request.url).pathname === ROOM_PATH
    ? forwardRoom(request, env)
    : handlerForEnv(env).handler(request)

/** The handler for one isolate, rebuilt only when the Worker's bindings change. */
let built: Readonly<{ env: Env; handler: ReturnType<typeof handlerFor> }> | undefined

/** What a Room upgrade needs from the Worker's env. */
export type RoomEnv = Readonly<{
  DB: D1Like
  ROOM: Fetcher
  ADMIN_PASSWORD: string
  SESSION_SECRET: string
}>

/** Forwards a Room upgrade once the session cookie checks out; 401 otherwise. */
export const forwardRoom = (request: Request, env: RoomEnv): Promise<Response> =>
  Effect.runPromise(
    Effect.provide(
      roomUpgrade(request).pipe(
        Effect.flatMap((upgrade) =>
          upgrade === undefined
            ? Effect.succeed(new Response('Sign in to join the room.', { status: 401 }))
            : Effect.promise(() =>
                env.ROOM.fetch(new Request(request, { headers: upgrade.headers })),
              ),
        ),
        Effect.catchCause(() =>
          Effect.succeed(new Response('Sign in to join the room.', { status: 401 })),
        ),
      ),
      Layer.mergeAll(
        storesFor(env.DB),
        Layer.succeed(Sessions, {
          adminPassword: env.ADMIN_PASSWORD,
          sessionSecret: env.SESSION_SECRET,
        }),
        SessionVerifierLive,
        ClockLive,
      ),
    ),
  )

const handlerForEnv = (env: Env) => {
  if (built?.env !== env) {
    built = {
      env,
      handler: handlerFor({
        db: env.DB,
        adminPassword: env.ADMIN_PASSWORD,
        sessionSecret: env.SESSION_SECRET,
      }),
    }
  }
  return built.handler
}

export default Sentry.withSentry(
  (env: Env) => ({
    dsn: env.SENTRY_DSN,
    release: env.SENTRY_RELEASE,
    // Sentry owns traces; Cloudflare Workers Observability keeps logs only (see `alchemy.run.ts`).
    // A request follows the browser's choice; one without a trace header is sampled on its own.
    tracesSampler: ({ parentSampled }) => parentSampled ?? 0.1,
    initialScope: { tags: { service: 'api-worker' } },
  }),
  {
    // The incoming request carries the browser's trace headers. The service binding passes the
    // same headers on, so one trace covers the browser, the website Worker, and the API Worker.
    fetch: handleRequest,
  },
)

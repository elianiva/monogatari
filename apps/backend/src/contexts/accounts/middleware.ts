import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { RpcMiddleware } from 'effect/rpc'
import { ApiError, Authenticated, ViewerService, type Viewer } from '@monogatari/rpc'
import { viewerForRequest } from './session.ts'
import { AccountsStore, Clock } from './store.ts'
import { Sessions, SessionVerifier } from './ports.ts'

type Middleware = RpcMiddleware.RpcMiddleware<Viewer, ApiError, never>
type Handler = Parameters<Middleware>[0]
type Options = Parameters<Middleware>[1]

/**
 * The server implementation of the `Authenticated` RPC middleware: it reads
 * the session cookie from the request headers, verifies it, and provides the
 * signed-in viewer to the handler. A request without a valid session fails
 * with `ApiError`, the one declared failure on the wire.
 */
export const ViewerLive = Layer.effect(
  Authenticated,
  Effect.gen(function* () {
    const store = yield* AccountsStore
    const clock = yield* Clock
    const sessions = yield* Sessions
    const verifier = yield* SessionVerifier
    const handle = (effect: Handler, options: Options): Handler =>
      Effect.gen(function* () {
        const viewer = yield* viewerForRequest(options.headers.cookie ?? null)
        if (viewer === undefined) return yield* new ApiError({ message: 'Sign in to continue.' })
        return yield* Effect.provideService(effect, ViewerService, viewer)
      }).pipe(
        Effect.provideService(AccountsStore, store),
        Effect.provideService(Clock, clock),
        Effect.provideService(Sessions, sessions),
        Effect.provideService(SessionVerifier, verifier),
      )
    // The RPC server types a handler as needing `Scope`, which `handle` does
    // not use; at run time the middleware is the same function.
    return Authenticated.of((effect, options) => handle(effect, options))
  }),
)

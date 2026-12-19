import { Context } from 'effect'
import { RpcMiddleware } from 'effect/rpc'
import { ApiError } from './errors.ts'
import type { Viewer } from './viewer.ts'

/**
 * The current viewer, provided to a handler by the `Authenticated` middleware.
 * Handlers read it with `yield* ViewerService`.
 */
export class ViewerService extends Context.Service<ViewerService, Viewer>()(
  'monogatari/rpc/ViewerService',
) {}

/**
 * The middleware every authenticated RPC carries: it reads the session cookie
 * and provides `ViewerService` to the handler. The API Worker implements it
 * with `Layer.effect(Authenticated, ...)` and `Authenticated.of`; the browser
 * sends its cookie with each request.
 */
export class Authenticated extends RpcMiddleware.Service<
  Authenticated,
  { provides: ViewerService }
>()('monogatari/rpc/Authenticated', { error: ApiError }) {}

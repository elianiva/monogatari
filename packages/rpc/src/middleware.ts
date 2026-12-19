import { Context } from 'effect'
import { RpcMiddleware } from 'effect/rpc'
import { ApiError } from './errors.ts'
import type { Viewer } from './viewer.ts'

type Middleware = RpcMiddleware.RpcMiddleware<Viewer, ApiError, never>

/**
 * The middleware every authenticated RPC carries: it reads the session cookie
 * and provides the current viewer. The API Worker implements it; the browser
 * sends its cookie with each request.
 *
 * The class extends `RpcMiddleware.Service` so the RPC runtime finds it by
 * key. The middleware function is built by `of`, because
 * `RpcMiddleware.Service` resolves its metadata types to `never` on this
 * class shape in Effect 4.2.1.
 */
export class Authenticated extends RpcMiddleware.Service<Authenticated, { provides: Viewer }>()(
  'monogatari/rpc/Authenticated',
  { error: ApiError },
) {
  /**
   * Builds the middleware from a function that wraps a handler. The wrapper
   * reads the services it needs from its closure, and its parameters are
   * untyped here because the RPC server types the handler's effect with a
   * `Scope` the wrapper only passes through.
   */
  static readonly of = (wrap: (effect: never, options: never) => unknown): Middleware => {
    // The wrapper takes and returns the RPC runtime's handler effect; the
    // cast only erases the handler type, which is the same value at run time.
    const service: unknown = wrap
    return service as Middleware
  }
}

/**
 * The current viewer, provided to a handler by the `Authenticated` middleware.
 * Handlers read it with `yield* ViewerService`.
 */
export class ViewerService extends Context.Service<ViewerService, Viewer>()(
  'monogatari/rpc/ViewerService',
) {}

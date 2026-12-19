import * as Sentry from '@sentry/cloudflare'
import { layerLogger, layerTracer } from '@sentry/effect'
import { Cause, ErrorReporter, Schema } from 'effect'
import * as HttpRouter from 'effect/http/HttpRouter'
import * as Layer from 'effect/Layer'
import { RpcSerialization, RpcServer } from 'effect/rpc'
import { Api, ApiError, RPC_PATH } from '@monogatari/rpc'
import { SystemHandlers } from './contexts/system/handlers.ts'

/**
 * The bindings the stack gives the API Worker. Sentry is optional: without a DSN
 * the SDK stays off and the Worker still serves the contract.
 */
export type Env = Readonly<{
  /** Students, settings, and notes. */
  DB: D1Database
  /** The Room Worker, which hosts the Table Durable Object. */
  ROOM: Fetcher
  SENTRY_DSN?: string
  SENTRY_RELEASE?: string
}>

/**
 * Sentry gets every failure Effect reports except `ApiError`: it is the declared
 * answer to a bad request, not a fault, so it stays out of the issue list. The
 * reporter hands a pretty-printed copy to its callback, so the decision reads the
 * original cause instead.
 */
const declaredAnswer = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.every(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      (Cause.isFailReason(reason) && Schema.is(ApiError)(reason.error)),
  )

const SentryErrors = ErrorReporter.layer(
  [
    ErrorReporter.make(({ cause, error }) => {
      if (declaredAnswer(cause)) return
      Sentry.captureException(error)
    }),
  ],
  { mergeWithExisting: true },
)

/** Effect spans become Sentry spans, and Effect logs reach Sentry next to the console. */
const SentryLive = Layer.mergeAll(SentryErrors, layerTracer, layerLogger)

/**
 * The dependencies the RPC surface needs. A context contributes its handler
 * layer, or the store or service its handlers depend on. A host adapter is
 * passed in here, never imported by a context.
 *
 * `worker.ts` passes the real adapters. A test passes fakes to replace one
 * context without starting the Worker.
 */
export type HandlerInput = Readonly<{
  system?: typeof SystemHandlers
}>

export const handlerFor = ({ system = SystemHandlers }: HandlerInput = {}) =>
  HttpRouter.toWebHandler(
    RpcServer.layerHttp({
      group: Api,
      path: RPC_PATH,
      protocol: 'http',
    }).pipe(
      Layer.provide(system),
      Layer.provideMerge(RpcSerialization.layerJson),
      Layer.provide(SentryLive),
    ),
  )

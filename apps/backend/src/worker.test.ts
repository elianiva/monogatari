import { assert, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import * as HttpRouter from 'effect/http/HttpRouter'
import { Rpc, RpcClient, RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc'
import { Api, ApiError, RPC_PATH, SystemRpc } from '@monogatari/rpc'
import { handlerFor } from './handler.ts'

const handler = handlerFor()

type WebHandler = Readonly<{
  handler: (request: Request) => Promise<Response>
}>

/**
 * An RPC client protocol whose HTTP requests go straight to a composed handler,
 * so the test covers request encoding, routing, the handler, and error mapping.
 */
const protocolThrough = (webHandler: WebHandler, path: string) =>
  RpcClient.layerProtocolHttp({ url: `http://api.test${path}` }).pipe(
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, async (input, init) =>
        webHandler.handler(new Request(input, init)),
      ),
    ),
  )

it.effect('the API Worker serves the shared RPC contract over HTTP', () =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Api)
    const response = yield* client.systemStatusGet()

    assert.deepStrictEqual(response, { message: 'The API Worker is connected.' })
  }).pipe(Effect.provide(protocolThrough(handler, RPC_PATH))),
)

it.effect('the composition root replaces one context with a fake handler layer', () => {
  const fakeSystem = SystemRpc.toLayer(
    Effect.succeed(
      SystemRpc.of({
        systemStatusGet: () => Effect.succeed({ message: 'From the fake layer.' }),
      }),
    ),
  )

  return Effect.gen(function* () {
    const client = yield* RpcClient.make(Api)
    const response = yield* client.systemStatusGet()

    assert.deepStrictEqual(response, { message: 'From the fake layer.' })
  }).pipe(Effect.provide(protocolThrough(handlerFor({ system: fakeSystem }), RPC_PATH)))
})

it.effect('the API Worker rejects unknown paths', () =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      handler.handler(new Request('http://api.test/unknown', { method: 'POST' })),
    )

    assert.strictEqual(response.status, 404)
  }),
)

const failurePath = '/api/failure'

const FailureRpc = RpcGroup.make(
  Rpc.make('failure', {
    success: Schema.Void,
    error: ApiError,
  }),
)

const failureHandler = HttpRouter.toWebHandler(
  RpcServer.layerHttp({
    group: FailureRpc,
    path: failurePath,
    protocol: 'http',
  }).pipe(
    Layer.provide(
      FailureRpc.toLayer(
        Effect.succeed(
          FailureRpc.of({
            failure: () => Effect.fail(new ApiError({ message: 'Declared failure' })),
          }),
        ),
      ),
    ),
    Layer.provideMerge(RpcSerialization.layerJson),
  ),
)

it.effect('a declared ApiError crosses the RPC transport', () =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(FailureRpc)
    const failure = yield* Effect.flip(client.failure())

    assert.instanceOf(failure, ApiError)
    assert.strictEqual(failure.message, 'Declared failure')
  }).pipe(Effect.provide(protocolThrough(failureHandler, failurePath))),
)

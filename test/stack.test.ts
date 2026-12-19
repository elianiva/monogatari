import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Test from '@alchemy.run/test/Vitest'
import { assert } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { Api, RPC_PATH, SESSION_PATH } from '@monogatari/rpc'
import Stack from '../alchemy.run.ts'

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
})

const stack = beforeAll(deploy(Stack))
afterAll(destroy(Stack))

/** A browser's RPC client, pointed at the website origin. */
const browserClient = (url: string) =>
  RpcClient.layerProtocolHttp({ url: new URL(RPC_PATH, url).href }).pipe(
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  )

test(
  'the website origin serves the RPC contract through the service binding',
  Effect.gen(function* () {
    const { url } = yield* stack
    assert.isDefined(url, 'The dev stack gives the website a local URL.')
    const refused = yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(Api)
      return yield* client.systemStatusGet()
    }).pipe(Effect.provide(browserClient(url)), Effect.flip)
    assert.include(refused.message, 'Sign in to continue.')
  }),
)

test(
  'the website origin serves the app shell',
  Effect.gen(function* () {
    const { url } = yield* stack
    assert.isDefined(url, 'The dev stack gives the website a local URL.')
    const response = yield* HttpClient.get(url).pipe(Effect.provide(FetchHttpClient.layer))

    assert.strictEqual(response.status, 200)
    assert.include(yield* response.text, '<div id="root">')
  }),
)

const cookieOf = (response: HttpClientResponse.HttpClientResponse): string =>
  (response.headers['set-cookie'] ?? '').split(';')[0] ?? ''

/** A student's first sign-in needs no password, only a name. */
test(
  'signing in through the website origin sets a cookie that opens the RPC',
  Effect.gen(function* () {
    const { url } = yield* stack
    assert.isDefined(url, 'The dev stack gives the website a local URL.')
    const request = yield* HttpClientRequest.bodyJson(
      HttpClientRequest.post(new URL(SESSION_PATH, url).href),
      { mode: 'guest', name: 'Budi', reading: 'ブディ' },
    )
    const signIn = yield* HttpClient.execute(request).pipe(Effect.provide(FetchHttpClient.layer))
    assert.strictEqual(signIn.status, 200)
    const cookie = cookieOf(signIn)
    assert.include(cookie, 'sensei=')

    const response = yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(Api)
      return yield* RpcClient.withHeaders(client.sessionGet(), { cookie })
    }).pipe(Effect.provide(browserClient(url)))
    assert.deepStrictEqual(response.viewer, {
      admin: false,
      userId: response.viewer?.userId,
      name: 'Budi',
      level: 'Low N5',
    })

    const profile = yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(Api)
      return yield* RpcClient.withHeaders(client.profileGet({}), { cookie })
    }).pipe(Effect.provide(browserClient(url)))
    assert.strictEqual(profile.student.name, 'Budi')
    assert.strictEqual(profile.student.reading, 'ブディ')
  }),
)

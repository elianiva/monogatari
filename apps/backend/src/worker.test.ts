import { assert, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import * as HttpRouter from 'effect/http/HttpRouter'
import { Rpc, RpcClient, RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { Api, ApiError, RPC_PATH, SESSION_PATH } from '@monogatari/rpc'
import { handlerFor, type HandlerInput } from './handler.ts'
import type { D1Like, D1Statement } from './platform/d1.ts'

const migration = readFileSync(
  new URL('../../../packages/store/migrations/0001_init.sql', import.meta.url),
  'utf8',
)

/** D1 values as `node:sqlite` accepts them. */
const bindable = (values: ReadonlyArray<unknown>): ReadonlyArray<SQLInputValue> =>
  values.filter(
    (value): value is SQLInputValue =>
      typeof value === 'string' || typeof value === 'number' || value === null,
  )

/** A D1-like binding over an in-memory `node:sqlite` database, for tests. */
const memoryDb = (): D1Like => {
  const db = new DatabaseSync(':memory:')
  db.exec(migration)
  const prepare = (sql: string): ReturnType<D1Like['prepare']> => {
    const statementFor = (values: ReadonlyArray<unknown>): D1Statement => {
      const statement = db.prepare(sql)
      return {
        all: async () => ({
          results: statement.all(...bindable(values)).map((row) => ({ ...row })),
        }),
        run: async () => {
          const result = statement.run(...bindable(values))
          return {
            meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
          }
        },
        bind: (...next: ReadonlyArray<unknown>) => statementFor(next),
      }
    }
    return statementFor([])
  }
  return {
    prepare,
    batch: async (statements) => {
      db.exec('BEGIN')
      try {
        for (const statement of statements) await statement.run()
        db.exec('COMMIT')
      } catch (cause) {
        db.exec('ROLLBACK')
        throw cause
      }
      return []
    },
  }
}

const inputFor = (overrides: Partial<HandlerInput> = {}): HandlerInput => ({
  db: memoryDb(),
  adminPassword: 'admin-pass',
  sessionSecret: 'test-secret',
  ...overrides,
})

type WebHandler = Readonly<{
  handler: (request: Request) => Promise<Response>
}>

/**
 * An RPC client protocol whose HTTP requests go straight to a composed handler,
 * so the test covers request encoding, routing, the handler, and error mapping.
 */
const protocolThrough = (webHandler: WebHandler, path: string, headers: HeadersInit = {}) =>
  RpcClient.layerProtocolHttp({ url: `http://api.test${path}` }).pipe(
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
        const request = new Request(input, init)
        for (const [name, value] of new Headers(headers)) request.headers.set(name, value)
        return webHandler.handler(request)
      }),
    ),
  )

const handler = handlerFor(inputFor())

/** The cookie a sign-in sets, or `undefined` when it set none. */
const cookieOf = (response: Response): string | undefined => {
  const set = response.headers.get('Set-Cookie')
  return set === null ? undefined : set.split(';')[0]
}

const signIn = (body: unknown, ip = '1.1.1.1') =>
  handler.handler(
    new Request(`http://api.test${SESSION_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify(body),
    }),
  )

it.effect('the API Worker serves the shared RPC contract over HTTP', () =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() => signIn({ mode: 'admin', password: 'admin-pass' }))
    assert.strictEqual(response.status, 200)
    const cookie = cookieOf(response) ?? ''
    const rpc = yield* Effect.promise(() =>
      handler.handler(
        new Request('http://api.test/api/rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            _tag: 'Request',
            id: 0,
            tag: 'systemStatusGet',
            payload: null,
            headers: [['cookie', cookie]],
          }),
        }),
      ),
    )
    assert.strictEqual(rpc.status, 200)
    const Envelope = Schema.Array(
      Schema.Struct({
        exit: Schema.Union([
          Schema.Struct({
            _tag: Schema.Literal('Success'),
            value: Schema.Struct({ message: Schema.String }),
          }),
          Schema.Struct({ _tag: Schema.String }),
        ]),
      }),
    )
    const body = yield* Effect.promise(() => rpc.text())
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Envelope))(body)
    const envelope = decoded[0]
    assert.strictEqual(envelope?.exit._tag, 'Success')
    assert.deepStrictEqual(envelope?.exit, {
      _tag: 'Success',
      value: { message: 'The API Worker is connected.' },
    })
  }),
)

it.effect('the API Worker rejects unknown paths', () =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      handler.handler(new Request('http://api.test/unknown', { method: 'POST' })),
    )
    assert.strictEqual(response.status, 404)
  }),
)

it.effect('a declared ApiError crosses the RPC transport', () => {
  const failurePath = '/api/failure'
  const FailureRpc = RpcGroup.make(
    Rpc.make('failure', {
      success: Schema.Void,
      error: ApiError,
    }),
  )
  const failureHandler = HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group: FailureRpc, path: failurePath, protocol: 'http' }).pipe(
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
  return Effect.gen(function* () {
    const client = yield* RpcClient.make(FailureRpc)
    const failure = yield* Effect.flip(client.failure())
    assert.instanceOf(failure, ApiError)
    assert.strictEqual(failure.message, 'Declared failure')
  }).pipe(Effect.provide(protocolThrough(failureHandler, failurePath)))
})

it.effect('signing in as a student creates a profile and sets a session cookie', () =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      signIn({ mode: 'guest', name: 'Budi', reading: 'ブディ' }),
    )
    assert.strictEqual(response.status, 200)
    const cookie = cookieOf(response) ?? ''
    const client = yield* RpcClient.make(Api)

    const session = yield* RpcClient.withHeaders(client.sessionGet(), { cookie })
    assert.deepStrictEqual(session.viewer, {
      admin: false,
      userId: 1,
      name: 'Budi',
      level: 'Low N5',
    })

    const profile = yield* RpcClient.withHeaders(client.profileGet({}), { cookie })
    assert.strictEqual(profile.student.reading, 'ブディ')

    const saved = yield* RpcClient.withHeaders(
      client.profileSave({
        id: 1,
        edit: { name: 'Budi', reading: 'ブディ', level: 'Mid N4', goals: 'Casual talk' },
      }),
      { cookie },
    )
    assert.strictEqual(saved.student.level, 'Mid N4')

    const denied = yield* Effect.flip(RpcClient.withHeaders(client.studentsList(), { cookie }))
    assert.instanceOf(denied, ApiError)
    assert.strictEqual(denied.message, 'Admins only.')
  }).pipe(Effect.provide(protocolThrough(handler, RPC_PATH))),
)

it.effect('a Room upgrade needs a session and the viewer header comes from the server', () =>
  Effect.gen(function* () {
    const seen: Array<string | null> = []
    const db = memoryDb()
    // The Room binding is a `Fetcher`; the Worker only calls `fetch` on it.
    const room: Fetcher = Object.assign(
      () => Promise.resolve(new Response(null, { status: 200 })),
      {
        fetch: (request: Request) => {
          seen.push(request.headers.get('x-monogatari-viewer'))
          return Promise.resolve(new Response(null, { status: 200 }))
        },
        connect: () => {
          throw new Error('Room tests do not connect sockets.')
        },
      },
    )
    // The test binding is `D1Like`; `handlerFor` takes `D1Like`, so the Worker's
    // `Env` is not needed here: `forwardRoom` only reads `DB` through `storesFor`.
    const env: Parameters<typeof forwardRoom>[1] = {
      DB: {
        prepare: (query: string) => db.prepare(query),
        batch: (statements: Array<D1Statement>) => db.batch(statements),
      },
      ROOM: room,
      ADMIN_PASSWORD: 'admin-pass',
      SESSION_SECRET: 'test-secret',
    }
    const { forwardRoom } = yield* Effect.promise(() => import('./worker.ts'))

    const anonymous = yield* Effect.promise(() =>
      forwardRoom(
        new Request('http://api.test/api/room', {
          headers: { 'x-monogatari-viewer': '{"admin":true}' },
        }),
        env,
      ),
    )
    assert.strictEqual(anonymous.status, 401)
    assert.lengthOf(seen, 0)

    const signInResponse = yield* Effect.promise(() =>
      handlerFor(inputFor({ db })).handler(
        new Request('http://api.test/api/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'guest', name: 'Budi' }),
        }),
      ),
    )
    const cookie = cookieOf(signInResponse) ?? ''
    const upgraded = yield* Effect.promise(() =>
      forwardRoom(
        new Request('http://api.test/api/room', {
          headers: { cookie, 'x-monogatari-viewer': '{"admin":true,"userId":null}' },
        }),
        env,
      ),
    )
    assert.strictEqual(upgraded.status, 200)
    assert.deepStrictEqual(seen, [
      JSON.stringify({ admin: false, userId: 1, name: 'Budi', level: 'Low N5' }),
    ])
  }),
)

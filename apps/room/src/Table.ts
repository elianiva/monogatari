import * as Cloudflare from '@alchemy.run/cloudflare'
import { Gemini, LanguageModel, Writer } from '@monogatari/ai'
import { ClientMessage, identityOf, ServerMessage, type TableEvent } from '@monogatari/rpc/table'
import { Viewer } from '@monogatari/rpc/viewer'
import { TableState } from '@monogatari/table/state'
import { initialTableState, stepTable, type TableOutput } from '@monogatari/table/table'
import { viewFor } from '@monogatari/table/view'
import { Clock, Effect, Layer, Option, Random, Result, Schema, Semaphore } from 'effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import type { RuntimeContext } from 'alchemy/RuntimeContext'
import { Database } from './Database.ts'
import { makeJobRunner } from './jobs.ts'
import { makePool } from './pool.ts'
import { d1Sql, durableSql } from './sql.ts'

/** The header the API Worker sets on the upgrade: the JSON of the signed-in `Viewer`. */
export const VIEWER_HEADER = 'x-monogatari-viewer'

/** The storage key of the persisted `TableState`. */
const STATE_KEY = 'table'

/** `WebSocket.OPEN`. */
const OPEN = 1

const ViewerJson = Schema.fromJsonString(Viewer)
const ClientJson = Schema.fromJsonString(ClientMessage)
const ServerJson = Schema.fromJsonString(ServerMessage)

/** The writer, the speech judge, and the HTTP client they call through, built once per object. */
const AiLive = Layer.mergeAll(
  Layer.effect(Writer, Writer.layer).pipe(
    Layer.provide(Layer.effect(LanguageModel, LanguageModel.layer)),
  ),
  Layer.effect(Gemini, Gemini.layer),
).pipe(Layer.provide(FetchHttpClient.layer))

type Bindings = Readonly<{
  state: Cloudflare.DurableObjectState['Service']
  db: Cloudflare.D1.QueryDatabaseClient
  writer: Writer['Service']
  gemini: Gemini['Service']
}>

/** The per-instance half of the Table: loads the saved state and returns the handlers. */
const instance = Effect.fn('Table.instance')(function* ({ state, db, writer, gemini }: Bindings) {
  const d1 = d1Sql(yield* db.raw)
  const pool = yield* makePool(durableSql(state.raw.storage), writer).pipe(Effect.orDie)
  const runner = makeJobRunner({
    writer,
    gemini,
    pool,
    d1,
    current: Effect.sync(() => current),
  })
  const permit = yield* Semaphore.make(1)

  const saved = yield* state.storage.get<unknown>(STATE_KEY)
  const loaded =
    saved === undefined
      ? Result.succeed(initialTableState())
      : Schema.decodeUnknownResult(TableState)(saved)
  if (Result.isFailure(loaded)) {
    yield* Effect.logError(
      `saved table state is invalid, starting fresh: ${loaded.failure.message}`,
    )
  }
  let current: TableState = Result.getOrElse(loaded, initialTableState)

  const viewerOf = (socket: Cloudflare.WebSocket) =>
    socket.getAttachment(Viewer).pipe(Effect.option)

  const send = Effect.fn('Table.send')(
    function* (socket: Cloudflare.WebSocket, message: ServerMessage) {
      if (socket.ws.readyState !== OPEN) return
      const text = yield* Schema.encodeEffect(ServerJson)(message)
      yield* socket.send(text)
    },
    Effect.catchCause((cause) => Effect.logWarning('could not send to a socket', cause)),
  )

  /** Sends each socket its own view, and each notice to the sockets of the viewer it names. */
  const broadcast = Effect.fn('Table.broadcast')(function* (out: TableOutput) {
    for (const socket of yield* state.getWebSockets()) {
      const viewer = yield* viewerOf(socket)
      if (Option.isNone(viewer)) continue
      yield* send(socket, { _tag: 'View', view: viewFor(out.state, viewer.value) })
      const token = identityOf(viewer.value).token
      for (const notice of out.notices) {
        if (notice.to === token) yield* send(socket, { _tag: 'Notice', message: notice.message })
      }
    }
  })

  /** One step of the table. The caller holds the permit. */
  const apply = Effect.fn('Table.apply')(
    function* (event: TableEvent): Effect.fn.Return<void, Schema.SchemaError, RuntimeContext> {
      const now = yield* Clock.currentTimeMillis
      const seed = (yield* Random.nextInt).toString(36)
      const out = yield* Effect.sync(() => stepTable(current, event, { now, seed }))
      current = out.state
      yield* state.storage.put(STATE_KEY, yield* Schema.encodeEffect(TableState)(out.state))
      if (out.wakeAt === null) yield* state.storage.deleteAlarm()
      else yield* state.storage.setAlarm(out.wakeAt)
      yield* broadcast(out)
      for (const task of runner.tasks(step, out.jobs, out.state)) yield* state.waitUntil(task)
    },
    Effect.catchCause((cause) => Effect.logError('table step failed', cause)),
  )

  /** Feeds one event, after every event before it has finished. */
  const step = Effect.fn('Table.step')(function* (
    event: TableEvent,
  ): Effect.fn.Return<void, never, RuntimeContext> {
    yield* apply(event)
  }, permit.withPermits(1))

  /**
   * Feeds a `Disconnect` for each page the table counts that has no open
   * socket, leaving `closing` out. A close or an error removes its socket
   * this way, and so does a restart that dropped every socket, so a page is
   * never counted twice or kept after it is gone.
   */
  const syncPresence = Effect.fn('Table.syncPresence')(function* (
    closing: Cloudflare.WebSocket | undefined,
  ) {
    const live = new Map<string, number>()
    for (const socket of yield* state.getWebSockets()) {
      if (closing !== undefined && socket.ws === closing.ws) continue
      const viewer = yield* viewerOf(socket)
      if (Option.isNone(viewer)) continue
      const token = identityOf(viewer.value).token
      live.set(token, (live.get(token) ?? 0) + 1)
    }
    for (const v of current.viewers) {
      const viewer = { userId: v.userId, admin: v.admin, name: v.name, level: v.profileLevel }
      for (let n = v.sockets - (live.get(v.token) ?? 0); n > 0; n--) {
        yield* apply({ _tag: 'Disconnect', viewer })
      }
    }
  }, permit.withPermits(1))

  yield* syncPresence(undefined)

  return {
    fetch: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const header = request.headers[VIEWER_HEADER]
      const viewer = yield* Schema.decodeUnknownEffect(ViewerJson)(header).pipe(Effect.option)
      if (Option.isNone(viewer)) {
        return HttpServerResponse.text('The Room needs a signed-in viewer.', { status: 400 })
      }
      const [response, socket] = yield* Cloudflare.upgrade()
      yield* socket.setAttachment(Viewer, viewer.value).pipe(Effect.orDie)
      yield* step({ _tag: 'Connect', viewer: viewer.value })
      return response
    }),
    webSocketMessage: Effect.fn('Table.webSocketMessage')(function* (
      socket: Cloudflare.WebSocket,
      message: string | ArrayBuffer,
    ) {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message)
      const decoded = yield* Schema.decodeEffect(ClientJson)(text).pipe(Effect.result)
      if (Result.isFailure(decoded)) {
        yield* Effect.logWarning(`ignored a malformed message: ${decoded.failure.message}`)
        return
      }
      const viewer = yield* viewerOf(socket)
      if (Option.isNone(viewer)) return
      yield* step({ _tag: 'Intent', viewer: viewer.value, intent: decoded.success.intent })
    }),
    webSocketClose: Effect.fn('Table.webSocketClose')(function* (socket: Cloudflare.WebSocket) {
      yield* syncPresence(socket)
    }),
    webSocketError: Effect.fn('Table.webSocketError')(function* (socket: Cloudflare.WebSocket) {
      yield* syncPresence(socket)
    }),
    alarm: () => step({ _tag: 'Wake' }),
  }
})

/**
 * The one table every Room page shares. Each open Room page is a hibernatable
 * WebSocket whose attachment holds its `Viewer`. Every event (a connect, a
 * close, an intent, a job's result, the alarm) runs through one serialized
 * step of `stepTable`. After each step the state is saved, the alarm is set to
 * the next deadline, every socket gets its own view, and the jobs the step
 * started run in the background.
 *
 * The outer Effect resolves the bindings once; the inner one runs per
 * instance, including after the object wakes from hibernation, and loads the
 * saved state.
 */
export class Table extends Cloudflare.DurableObject<Table>()(
  'Table',
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState
    const db = yield* Cloudflare.D1.QueryDatabase(yield* Database).pipe(
      Effect.provide(Cloudflare.D1.QueryDatabaseBinding),
    )
    const writer = yield* Writer
    const gemini = yield* Gemini
    return { state, db, writer, gemini }
  }).pipe(Effect.map(instance), Effect.provide(AiLive)),
) {}

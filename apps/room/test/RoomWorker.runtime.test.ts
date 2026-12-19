import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Test from '@alchemy.run/test/Vitest'
import { assert } from '@effect/vitest'
import {
  type ServerMessage,
  ServerMessage as ServerMessageSchema,
  type TableIntent,
  type TableView,
} from '@monogatari/rpc/table'
import type { Viewer } from '@monogatari/rpc/viewer'
import * as Effect from 'effect/Effect'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import RoomWorker from '../src/RoomWorker.ts'
import { VIEWER_HEADER } from '../src/Table.ts'

const { test } = Test.make({ dev: true, providers: Cloudflare.providers(), sidecar: false })

const ServerJson = Schema.fromJsonString(ServerMessageSchema)

/**
 * Node's WebSocket (undici) sends request headers from its init, which the API
 * Worker's forwarded upgrade carries; the DOM constructor type has no such init.
 */
const socketWith = (url: string, headers: Record<string, string>): WebSocket =>
  Reflect.construct(WebSocket, [url.replace(/^http/, 'ws'), { headers }])

type Client = Readonly<{
  /** Every message the table sent, with its raw text. */
  inbox: Queue.Queue<Readonly<{ text: string; message: ServerMessage }>>
  send: (intent: TableIntent) => Effect.Effect<void>
  raw: (text: string) => Effect.Effect<void>
}>

/**
 * Opens a Room socket the way the API Worker forwards one: with the viewer's
 * JSON in the header, or no header at all. Fails when the upgrade is refused.
 */
const open = (url: string, viewer: Viewer | undefined) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const inbox = yield* Queue.unbounded<Readonly<{ text: string; message: ServerMessage }>>()
      const socket = socketWith(
        url,
        viewer === undefined ? {} : { [VIEWER_HEADER]: JSON.stringify(viewer) },
      )
      socket.addEventListener('message', (event) => {
        const text = String(event.data)
        const decoded = Schema.decodeResult(ServerJson)(text)
        if (Result.isSuccess(decoded)) Queue.offerUnsafe(inbox, { text, message: decoded.success })
      })
      yield* Effect.callback<void, string>((resume) => {
        socket.addEventListener('open', () => resume(Effect.void))
        socket.addEventListener('error', () => resume(Effect.fail('refused')))
      })
      const send = (intent: TableIntent) =>
        Effect.sync(() => socket.send(JSON.stringify({ _tag: 'Intent', intent })))
      const raw = (text: string) => Effect.sync(() => socket.send(text))
      return { socket, client: { inbox, send, raw } satisfies Client }
    }),
    ({ socket }) => Effect.sync(() => socket.close()),
  ).pipe(Effect.map(({ client }) => client))

/** Takes messages until a View matches `done`, and returns it with its raw text. */
const viewWhere = Effect.fnUntraced(function* (client: Client, done: (view: TableView) => boolean) {
  for (;;) {
    const { text, message } = yield* Queue.take(client.inbox)
    if (message._tag === 'View' && done(message.view)) return { text, view: message.view }
  }
}, Effect.timeout('20 seconds'))

const aki: Viewer = { userId: 1, admin: false, name: 'Aki', level: 'Mid N5' }
const ben: Viewer = { userId: 2, admin: false, name: 'Ben', level: 'Low N4' }

test.provider('the Table hosts the Room for every open page', (stack) =>
  Effect.gen(function* () {
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- ScratchStack erases provider errors; orDie closes them at this test boundary.
    const worker = yield* stack.deploy(RoomWorker).pipe(Effect.orDie)
    const url = yield* Effect.fromNullishOr(worker.url).pipe(Effect.orDie)

    // An upgrade without a viewer, or with one that does not decode, is refused.
    assert.strictEqual(yield* Effect.flip(open(url, undefined)), 'refused')
    const bad = socketWith(url, { [VIEWER_HEADER]: '{' })
    const refused = yield* Effect.callback<string>((resume) => {
      bad.addEventListener('open', () => resume(Effect.succeed('open')))
      bad.addEventListener('error', () => resume(Effect.succeed('refused')))
    })
    assert.strictEqual(refused, 'refused')

    // Two viewers each get their own View on connect.
    const a = yield* open(url, aki)
    const b = yield* open(url, ben)
    const first = yield* viewWhere(a, (v) => v.viewer.name === 'Aki')
    yield* viewWhere(b, (v) => v.viewer.name === 'Ben')
    assert.isTrue(first.view.present.some((p) => p.you && p.name === 'Aki'))

    // A malformed message is ignored, and the socket keeps working.
    yield* a.raw('hello')
    yield* a.raw(JSON.stringify({ _tag: 'Intent', intent: { _tag: 'story.fly' } }))
    yield* a.send({ _tag: 'story.furi' })
    const furi = yield* viewWhere(a, (v) => v.switches.furiHidden)
    assert.isTrue(furi.view.switches.furiHidden)
    // Aki's switch is not in Ben's view.
    const benAfterFuri = yield* viewWhere(
      b,
      (v) => v.present.length === 2 && !v.switches.furiHidden,
    )
    assert.isFalse(benAfterFuri.view.switches.furiHidden)

    // Aki starts a solo story; the mock writer plans it and writes its lines.
    yield* a.send({ _tag: 'story.join' })
    yield* a.send({ _tag: 'story.solo', on: true })
    yield* a.send({ _tag: 'story.ready' })
    yield* viewWhere(a, (v) => v.story.phase === 'generating')
    const written = yield* viewWhere(
      a,
      (v) =>
        v.story.phase !== 'generating' &&
        v.story.lines.length > 0 &&
        v.story.lines.every((l) => l.status === 'ready'),
    )
    assert.strictEqual(written.view.story.phase, 'briefing')
    assert.isTrue(written.view.story.seated)
    assert.isDefined(written.view.story.briefing)

    // Ben watches the same game, without Aki's briefing, seat, or token.
    const watched = yield* viewWhere(
      b,
      (v) => v.story.phase === 'briefing' && v.story.lines.every((l) => l.status === 'ready'),
    )
    assert.isFalse(watched.view.story.seated)
    assert.isUndefined(watched.view.story.briefing)
    assert.isFalse(watched.view.story.seats.some((s) => s.you))
    assert.strictEqual(watched.view.viewer.name, 'Ben')
    assert.notInclude(watched.text, '"u1"')
  }).pipe(Effect.scoped),
)

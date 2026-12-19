import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Test from '@alchemy.run/test/Vitest'
import { assert } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import RoomWorker from '../src/RoomWorker.ts'

const { test } = Test.make({ dev: true, providers: Cloudflare.providers(), sidecar: false })

/** Opens a WebSocket to the Worker and resolves with the first message after `send`. */
const echo = (url: string, send: string) =>
  Effect.callback<string>((resume) => {
    const socket = new WebSocket(url.replace(/^http/, 'ws'))
    socket.addEventListener('open', () => socket.send(send))
    socket.addEventListener('message', (event) => {
      resume(Effect.succeed(String(event.data)))
      socket.close()
    })
    return Effect.sync(() => socket.close())
  })

test.provider('the bundled RoomWorker accepts a WebSocket on the table', (stack) =>
  Effect.gen(function* () {
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- ScratchStack erases provider errors; orDie closes them at this test boundary.
    const worker = yield* stack.deploy(RoomWorker).pipe(Effect.orDie)
    const url = yield* Effect.fromNullishOr(worker.url).pipe(Effect.orDie)

    assert.strictEqual(yield* echo(url, 'hello').pipe(Effect.timeout('10 seconds')), 'hello')
  }).pipe(Effect.scoped),
)

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Effect from 'effect/Effect'

/**
 * The one table every Room page shares. It holds each open Room page as a
 * hibernatable WebSocket and runs the activity at the table.
 *
 * The outer Effect resolves the instance state once; the inner one runs per
 * instance, including after the object wakes from hibernation.
 */
export class Table extends Cloudflare.DurableObject<Table>()(
  'Table',
  Effect.map(Cloudflare.DurableObjectState, (state) =>
    Effect.succeed({
      fetch: Effect.gen(function* () {
        const [response] = yield* Cloudflare.upgrade()
        return response
      }),
      webSocketMessage: Effect.fn('Table.webSocketMessage')(function* (
        _socket: Cloudflare.WebSocket,
        message: string | ArrayBuffer,
      ) {
        const text = typeof message === 'string' ? message : new TextDecoder().decode(message)
        for (const peer of yield* state.getWebSockets()) {
          yield* peer.send(text)
        }
      }),
    }),
  ),
) {}

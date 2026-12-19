import * as Effect from 'effect/Effect'
import { SessionRpc, ViewerService } from '@monogatari/rpc'

/** The RPCs any signed-in viewer can call. */
export const SessionHandlers = SessionRpc.toLayer(
  Effect.succeed(
    SessionRpc.of({
      sessionGet: Effect.fn('Session.sessionGet')(function* () {
        const viewer = yield* ViewerService
        return {
          viewer: viewer.admin
            ? { userId: null, admin: true, name: viewer.name, level: '' }
            : { userId: viewer.userId, admin: false, name: viewer.name, level: viewer.level },
        }
      }),
    }),
  ),
)

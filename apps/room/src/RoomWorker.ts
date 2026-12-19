import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Effect from 'effect/Effect'
import * as HttpServerRequest from 'effect/http/HttpServerRequest'
import { compatibility, observability } from '../../../workers.ts'
import { Table } from './Table.ts'

/** The Room has one table, so every Room page reaches the same Durable Object. */
const TABLE = 'main'

/**
 * Hosts the Table Durable Object. It has no public URL: the API Worker checks
 * the session and forwards each Room WebSocket through the `ROOM` binding.
 */
export default class RoomWorker extends Cloudflare.Worker<RoomWorker>()(
  'RoomWorker',
  { main: import.meta.url, compatibility, observability, workersDev: false },
  Effect.gen(function* () {
    const tables = yield* Table
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        return yield* tables.getByName(TABLE).fetch(request)
      }),
    }
  }),
) {}

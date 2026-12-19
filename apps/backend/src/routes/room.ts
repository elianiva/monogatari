import * as Effect from 'effect/Effect'
import type { Viewer } from '@monogatari/rpc'
import type { AccountsStore, Clock } from '../contexts/accounts/store.ts'
import type { Sessions, SessionVerifier } from '../contexts/accounts/ports.ts'
import { viewerForRequest } from '../contexts/accounts/session.ts'

/** The header the Room Worker reads the signed-in viewer from. */
export const VIEWER_HEADER = 'x-monogatari-viewer'

/** What a Room upgrade forwards: the viewer header value, and the request headers. */
export type RoomUpgrade = Readonly<{ viewer: Viewer; headers: Headers }>

/**
 * Decides what a Room upgrade forwards: the signed-in viewer, or `undefined`
 * when the session cookie is missing or invalid. The viewer comes from the
 * session only: any incoming `x-monogatari-viewer` header is dropped.
 */
export const roomUpgrade = (
  request: Request,
): Effect.Effect<
  RoomUpgrade | undefined,
  never,
  AccountsStore | Clock | Sessions | SessionVerifier
> =>
  Effect.gen(function* () {
    const viewer = yield* viewerForRequest(request.headers.get('cookie'))
    if (viewer === undefined) return undefined
    const headers = new Headers(request.headers)
    headers.delete(VIEWER_HEADER)
    headers.set(VIEWER_HEADER, JSON.stringify(viewer satisfies Viewer))
    return { viewer, headers }
  })

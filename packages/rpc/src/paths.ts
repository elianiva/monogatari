/**
 * Path prefix served by the API Worker. The website Worker forwards this
 * prefix to the API through its service binding, so `alchemy.run.ts` derives
 * its `runWorkerFirst` rule from this value.
 */
export const API_PREFIX = '/api'

export const RPC_PATH = `${API_PREFIX}/rpc`

/**
 * Sign-in and sign-out. Plain HTTP routes, not RPC, because they set and clear
 * the session cookie.
 */
export const SESSION_PATH = `${API_PREFIX}/session`

/**
 * The Room's WebSocket. The API Worker checks the session, then forwards the
 * upgrade to the Table Durable Object in the Room Worker.
 */
export const ROOM_PATH = `${API_PREFIX}/room`

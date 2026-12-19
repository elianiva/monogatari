import { Context, Schema, type Effect } from 'effect'

export const SessionConfig = Schema.Struct({
  /** The admin password, compared in constant time. */
  adminPassword: Schema.String,
  /** The HMAC key that signs the session cookie. */
  sessionSecret: Schema.String,
})
export type SessionConfig = typeof SessionConfig.Type

/** The secrets and the session signing and comparison the accounts context needs. */
export class Sessions extends Context.Service<Sessions, SessionConfig>()(
  'monogatari/backend/Sessions',
) {}

/**
 * Signs and compares session cookies. The platform adapter implements this
 * with Web Crypto; tests use a deterministic signer.
 */
export class SessionVerifier extends Context.Service<
  SessionVerifier,
  Readonly<{
    /** The base64url HMAC-SHA256 of `value`, or `undefined` when signing fails. */
    sign: (secret: string, value: string) => Effect.Effect<string | undefined>
    /** Compares two strings without leaking where they differ. */
    equals: (left: string, right: string) => boolean
  }>
>()('monogatari/backend/SessionVerifier') {}

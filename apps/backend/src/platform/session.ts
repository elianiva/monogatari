import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Base64Url } from 'effect/encoding'
import { SessionVerifier } from '../contexts/accounts/ports.ts'

/** HMAC-SHA256 over the session secret, base64url without padding, as `auth.go` signs. */
const sign = (secret: string, value: string): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    try: async () => {
      const encoder = new TextEncoder()
      const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      )
      const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value))
      return Base64Url.encode(new Uint8Array(signature))
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined))

/** Compares two strings without leaking where they differ. */
export const constantTimeEqual = (left: string, right: string): boolean => {
  const a = new TextEncoder().encode(left)
  const b = new TextEncoder().encode(right)
  let diff = a.length ^ b.length
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

/** The Web Crypto session signer for the API Worker. */
export const SessionVerifierLive = Layer.succeed(SessionVerifier, {
  sign,
  equals: constantTimeEqual,
})

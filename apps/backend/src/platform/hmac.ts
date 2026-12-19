import * as Effect from 'effect/Effect'
import { Base64Url } from 'effect/encoding'
import * as Schema from 'effect/Schema'

/**
 * Web Crypto HMAC-SHA256 over the session secret, base64url without padding,
 * as `auth.go` signs the session cookie value.
 */
export const hmacSha256 = (secret: string, value: string): Effect.Effect<string, HmacError> =>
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
    catch: (cause) =>
      new HmacError({ message: cause instanceof Error ? cause.message : String(cause) }),
  })

export class HmacError extends Schema.TaggedError<HmacError, { readonly brand: unique symbol }>()(
  'HmacError',
  {
    message: Schema.String,
  },
) {}

/** Compares two strings without leaking where they differ. */
export const constantTimeEqual = (left: string, right: string): boolean => {
  const a = new TextEncoder().encode(left)
  const b = new TextEncoder().encode(right)
  let diff = a.length ^ b.length
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

import { Context, Effect, Layer, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { RpcClient, RpcClientError, RpcSerialization } from 'effect/rpc'
import { Api, RPC_PATH, SESSION_PATH } from '@monogatari/rpc'

/**
 * The API Worker's RPC client, reached through the website origin. The
 * `apps/web/tsconfig.json` override allows `effect/rpc` in this folder only,
 * because the client is the one place the browser touches an unstable API.
 * The session cookie rides on every request, so the client sends credentials.
 */
export class ApiRpc extends Context.Service<
  ApiRpc,
  RpcClient.FromGroup<typeof Api, RpcClientError.RpcClientError>
>()('monogatari/web/ApiRpc') {
  static readonly layer = Layer.effect(ApiRpc, RpcClient.make(Api)).pipe(
    Layer.provide(RpcClient.layerProtocolHttp({ url: RPC_PATH })),
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: 'same-origin' })),
  )
}

/** Sign-out could not reach the API Worker. The cookie clears on the next load. */
export class SessionApiError extends Schema.TaggedError<
  SessionApiError,
  { readonly message: string }
>()('SessionApiError', { message: Schema.String }) {}

/**
 * The session routes are plain HTTP, because sign-in sets and sign-out clears
 * the cookie. The RPC client cannot send a `DELETE`, so sign-out goes through
 * the HTTP client here.
 */
/** The RPC client's service type, named here so `src/app` needs no `effect/rpc` import. */
export type ApiRpcClient = RpcClient.FromGroup<typeof Api, RpcClientError.RpcClientError>

export class SessionApi extends Context.Service<
  SessionApi,
  Readonly<{
    signOut: Effect.Effect<void, SessionApiError>
    signIn: (input: SignInRequest) => Effect.Effect<SignInReply, SessionApiError>
  }>
>()('monogatari/web/SessionApi') {
  static readonly layer = Layer.effect(
    SessionApi,
    Effect.map(HttpClient.HttpClient, (http) => ({
      signOut: http.execute(HttpClientRequest.make('DELETE')(SESSION_PATH)).pipe(
        Effect.asVoid,
        Effect.mapError((error) => new SessionApiError({ message: error.message })),
      ),
      signIn: (input) =>
        http
          .execute(
            HttpClientRequest.make('POST')(SESSION_PATH).pipe(
              HttpClientRequest.bodyJsonUnsafe(input),
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(SignInReply)),
            Effect.mapError((error) => new SessionApiError({ message: error.message })),
          ),
    })),
  ).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: 'same-origin' })),
  )
}

const SignInInput = Schema.Struct({
  mode: Schema.Literals(['guest', 'admin']),
  name: Schema.optionalKey(Schema.String),
  reading: Schema.optionalKey(Schema.String),
  password: Schema.optionalKey(Schema.String),
  pass: Schema.optionalKey(Schema.String),
})

const SignInReply = Schema.Struct({
  viewer: Schema.NullOr(Schema.Unknown),
  error: Schema.optionalKey(Schema.String),
})

/** What the sign-in call takes and answers. */
export type SignInRequest = typeof SignInInput.Type
export type SignInReply = typeof SignInReply.Type

import { Context, Effect, Duration, Result, Schema } from 'effect'
import { parseUnknown } from './template.ts'
import { HttpClient, HttpClientRequest } from 'effect/http'
import {
  type Adapter,
  type ChatMessage,
  defaultModel,
  type Pick,
  requireAdapter,
  requestBody,
  requestHeaders,
  splitModels,
  type WriterSettings,
} from './adapters.ts'
import {
  ApiError,
  ChatError,
  GenerateError,
  TransportError,
  UnknownProviderError,
} from './errors.ts'

/**
 * The language-model client: one chat-completion call per request, with the
 * JSON-mode fallback and the generate loop (retry, JSON repair, validation)
 * that the Go writer has. It reads the keys and settings on each call, so a
 * change in Settings applies to the next call.
 */

/** The OpenAI chat-completions reply, as far as the writer reads it. */
const Completion = Schema.Struct({
  choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})
const decodeCompletion = Schema.decodeUnknownResult(Completion)

type ChatFailure = ApiError | ChatError | TransportError

/** The failure of one chat call, as a plain value for callers outside an Effect. */
export type ChatErrorValue = ChatFailure

const truncate = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s)

export class LanguageModel extends Context.Service<
  LanguageModel,
  {
    /**
     * Sends one chat completion. `jsonMode` asks for a JSON object unless the
     * model is known to reject JSON mode, in which case the request is retried
     * without it. The models that reject it are remembered per adapter and model.
     */
    readonly chat: (
      settings: WriterSettings,
      model: string,
      messages: ReadonlyArray<ChatMessage>,
      jsonMode: boolean,
      pick?: Pick,
    ) => Effect.Effect<string, ChatFailure>
    /**
     * Runs the generate loop: up to four attempts, rotating through the
     * model list, waiting 2 s times the attempt number after a failed call,
     * and sending the rejection back to the model to correct its JSON.
     * `check` returns a rejection message, or null when the value is good.
     */
    readonly generate: <A>(
      name: string,
      settings: WriterSettings,
      prompt: string,
      decode: (raw: unknown) => Result.Result<A, string>,
      check: (value: A) => string | null,
    ) => Effect.Effect<A, GenerateError>
  }
>()('monogatari/ai/LanguageModel') {
  static readonly layer = Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    // Models that rejected JSON mode, keyed by adapter and model. The Go writer keeps this per
    // process too, so a model that rejects JSON mode is asked without it on the next call.
    const noFormat = new Set<string>()

    const post = Effect.fnUntraced(function* (
      a: Adapter,
      model: string,
      messages: ReadonlyArray<ChatMessage>,
      jsonMode: boolean,
    ): Effect.fn.Return<string, ApiError | ChatError | TransportError> {
      const request = HttpClientRequest.post(a.url).pipe(
        HttpClientRequest.setHeaders(requestHeaders(a)),
        HttpClientRequest.bodyJsonUnsafe(requestBody(a, model, messages, jsonMode, false)),
      )
      const response = yield* client
        .execute(request)
        .pipe(
          Effect.mapError(
            (error) => new TransportError({ message: String(error.message ?? error) }),
          ),
        )
      const text = yield* response.text.pipe(
        Effect.mapError((error) => new TransportError({ message: String(error.message ?? error) })),
      )
      if (response.status !== 200) {
        return yield* new ApiError({
          who: a.name,
          status: response.status,
          body: truncate(text, 300),
        })
      }
      const parsed = Result.try(() => parseUnknown(text))
      if (Result.isFailure(parsed)) {
        return yield* new ChatError({ message: `invalid JSON from ${a.name}` })
      }
      const completion = decodeCompletion(parsed.success)
      if (Result.isFailure(completion)) {
        return yield* new ChatError({ message: `invalid response from ${a.name}` })
      }
      const out = completion.success
      if (out.error !== undefined) {
        return yield* new ChatError({ message: `${a.name}: ${out.error.message}` })
      }
      const first = out.choices[0]
      if (first === undefined || first.message.content.trim() === '') {
        return yield* new ChatError({ message: 'empty response' })
      }
      return first.message.content
    })

    /** The models a call rotates through: a picked model beats the list, which beats the provider default. */
    const modelsForCall = (a: Adapter, settings: WriterSettings): ReadonlyArray<string> => {
      if (settings.model !== undefined && settings.model !== '') return [settings.model]
      const listed = splitModels(settings.models, defaultModel(a.name))
      return listed.length > 0 ? listed : [defaultModel(a.name)]
    }

    const chat: LanguageModel['Service']['chat'] = Effect.fn('LanguageModel.chat')(
      function* (settings, model, messages, jsonMode, pick) {
        const adapter = requireAdapter(settings, pick)
        if (adapter instanceof UnknownProviderError) {
          return yield* new ChatError({ message: adapter.message })
        }
        const a = adapter
        const key = `${a.name}:${model}`
        const skip = noFormat.has(key)
        if (!jsonMode || skip) return yield* post(a, model, messages, false)
        const first = yield* post(a, model, messages, true).pipe(
          Effect.catchIf(
            (error) => error._tag === 'ApiError' && error.status === 400,
            () => Effect.succeed(null),
          ),
        )
        if (first !== null) return first
        noFormat.add(key)
        return yield* post(a, model, messages, false)
      },
    )

    const extractJSON = (s: string): string => {
      const i = s.indexOf('{')
      const j = s.lastIndexOf('}')
      if (i < 0 || j < i) return s
      return s.slice(i, j + 1)
    }

    const generate: LanguageModel['Service']['generate'] = Effect.fn('LanguageModel.generate')(
      function* (name, settings, prompt, decode, check) {
        const adapter = requireAdapter(settings)
        if (adapter instanceof UnknownProviderError)
          return yield* new GenerateError({ message: adapter.message })
        const models = modelsForCall(adapter, settings)
        let feedback = ''
        let last = 'no attempt was made'
        for (let attempt = 0; attempt < 4; attempt++) {
          const model = models[attempt % models.length] ?? ''
          const messages: Array<ChatMessage> = [{ role: 'user', content: prompt }]
          if (feedback !== '') {
            messages.push({
              role: 'user',
              content: `Your previous JSON was rejected: ${feedback}. Return the corrected JSON only.`,
            })
          }
          const reply = yield* chat(settings, model, messages, true).pipe(Effect.result)
          if (Result.isFailure(reply)) {
            last = describe(reply.failure)
            feedback = ''
            yield* Effect.logWarning(`${name} attempt ${attempt + 1} (${model}): ${last}`)
            yield* Effect.sleep(Duration.millis((attempt + 1) * 2000))
            continue
          }
          const parsed = Result.try(() => parseUnknown(extractJSON(reply.success)))
          if (Result.isFailure(parsed)) {
            last = 'invalid JSON'
            feedback = `invalid JSON: ${String(parsed.failure)}`
            yield* Effect.logWarning(`${name} attempt ${attempt + 1} (${model}): ${last}`)
            continue
          }
          const decoded = decode(parsed.success)
          if (Result.isFailure(decoded)) {
            last = decoded.failure
            feedback = decoded.failure
            yield* Effect.logWarning(
              `${name} attempt ${attempt + 1} (${model}): invalid JSON: ${last}`,
            )
            continue
          }
          const rejected = check(decoded.success)
          if (rejected !== null) {
            last = rejected
            feedback = rejected
            yield* Effect.logWarning(
              `${name} attempt ${attempt + 1} (${model}): rejected: ${rejected}`,
            )
            continue
          }
          return decoded.success
        }
        return yield* new GenerateError({ message: last })
      },
    )

    return LanguageModel.of({ chat, generate })
  }).pipe(Effect.withSpan('LanguageModel.layer'))

  /** Provides the service over whatever `HttpClient` is in context. */
  static readonly live = LanguageModel.layer
}

/** A one-line description of a chat failure, for logs and the final error. */
export const describe = (error: ChatFailure | UnknownProviderError): string => {
  switch (error._tag) {
    case 'ApiError':
      return `${error.who} ${error.status}: ${error.body}`
    case 'ChatError':
      return error.message
    case 'TransportError':
      return error.message
    case 'UnknownProviderError':
      return error.message
  }
}

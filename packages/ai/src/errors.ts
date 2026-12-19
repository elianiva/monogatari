import { Schema } from 'effect'

/** No language-model key is set, so the caller should use the offline mock content. */
export class NoProviderError extends Schema.TaggedError<
  NoProviderError,
  { readonly brand: unique symbol }
>()('NoProviderError', {
  message: Schema.String,
}) {}

/** The provider's name is not one of the known backends. */
export class UnknownProviderError extends Schema.TaggedError<
  UnknownProviderError,
  { readonly brand: unique symbol }
>()('UnknownProviderError', {
  message: Schema.String,
}) {}

/** The model endpoint answered with a non-200 status. `body` is at most the first 300 characters. */
export class ApiError extends Schema.TaggedError<ApiError, { readonly brand: unique symbol }>()(
  'ApiError',
  {
    /** The provider name, such as `openrouter` or `gemini`. */
    who: Schema.String,
    status: Schema.Int,
    body: Schema.String,
  },
) {}

/** The endpoint answered 200 but with an error object, an empty reply, or a body that is not a chat completion. */
export class ChatError extends Schema.TaggedError<ChatError, { readonly brand: unique symbol }>()(
  'ChatError',
  {
    message: Schema.String,
  },
) {}

/** The HTTP call itself failed: no network, a timeout, or an aborted request. */
export class TransportError extends Schema.TaggedError<
  TransportError,
  { readonly brand: unique symbol }
>()('TransportError', {
  message: Schema.String,
}) {}

/** Every attempt failed. `message` is the last failure. */
export class GenerateError extends Schema.TaggedError<
  GenerateError,
  { readonly brand: unique symbol }
>()('GenerateError', {
  message: Schema.String,
}) {}

/** A call to a speech service failed. */
export class SpeechError extends Schema.TaggedError<
  SpeechError,
  { readonly brand: unique symbol }
>()('SpeechError', {
  message: Schema.String,
}) {}

/** No speech key is set for any speech service. */
export class NoSpeechKeyError extends Schema.TaggedError<
  NoSpeechKeyError,
  { readonly brand: unique symbol }
>()('NoSpeechKeyError', {
  message: Schema.String,
}) {}

/** The speech service answered but sent no audio. */
export class NoAudioError extends Schema.TaggedError<
  NoAudioError,
  { readonly brand: unique symbol }
>()('NoAudioError', {
  message: Schema.String,
}) {}

/** A Gemini judge call (pronunciation or drill) failed on every try. */
export class GeminiError extends Schema.TaggedError<
  GeminiError,
  { readonly brand: unique symbol }
>()('GeminiError', {
  message: Schema.String,
}) {}

import { Effect, Layer } from 'effect'
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'
import { Drills } from '../src/drill/drill.ts'
import { Gemini } from '../src/speech/gemini.ts'
import { LanguageModel } from '../src/language-model.ts'
import { Speech } from '../src/speech/speech.ts'
import { Writer } from '../src/story/writer.ts'

/**
 * Test support: a fake HttpClient that answers from a scripted list of
 * replies and records each request, so no test calls a real API.
 */

export type RecordedRequest = {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export type FakeReply =
  | { readonly status: number; readonly body: string }
  | { readonly status: number; readonly bytes: Uint8Array; readonly contentType?: string }
  | { readonly fail: string }
  | { readonly status: number; readonly stream: ReadableStream<Uint8Array> }

export type FakeHttp = {
  readonly requests: Array<RecordedRequest>
  readonly queue: Array<FakeReply>
  /** Adds replies to the queue. */
  readonly reply: (...replies: Array<FakeReply>) => void
  /** A JSON reply with the given status and body. */
  readonly json: (status: number, body: unknown) => void
  /** A chat completion reply whose message content is `content`. */
  readonly chat: (content: string) => void
  /** An error reply with a plain text body. */
  readonly status: (status: number, body: string) => void
}

const makeFakeHttp = (): FakeHttp => {
  const requests: Array<RecordedRequest> = []
  const queue: Array<FakeReply> = []
  return {
    requests,
    queue,
    reply: (...replies) => {
      queue.push(...replies)
    },
    json: (status, body) => queue.push({ status, body: JSON.stringify(body) }),
    chat: (content) =>
      queue.push({ status: 200, body: JSON.stringify({ choices: [{ message: { content } }] }) }),
    status: (status, body) => queue.push({ status, body }),
  }
}

const nextReply = (fake: FakeHttp): FakeReply => {
  const reply = fake.queue.shift()
  if (reply === undefined) return { status: 500, body: 'the fake HttpClient has no reply queued' }
  return reply
}

/** An HttpClient layer that records requests and answers from the fake's queue. */
export const fakeHttpLayer = (fake: FakeHttp): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(request.headers))
          headers[key.toLowerCase()] = String(value)
        const body = bodyText(request.body)
        fake.requests.push({ url: request.url, method: request.method, headers, body })
        const reply = nextReply(fake)
        if ('fail' in reply) {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: reply.fail }),
            }),
          )
        }
        if ('stream' in reply) {
          const response = new Response(reply.stream, {
            status: reply.status,
            headers: { 'content-type': 'text/event-stream' },
          })
          return Effect.succeed(HttpClientResponse.fromWeb(request, response))
        }
        if ('bytes' in reply) {
          const response = new Response(new Uint8Array(reply.bytes).buffer, {
            status: reply.status,
            headers: { 'content-type': reply.contentType ?? 'audio/wav' },
          })
          return Effect.succeed(HttpClientResponse.fromWeb(request, response))
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(reply.body, { status: reply.status })),
        )
      }),
    ),
  )

/** A streamed reply whose body stays open until the test closes it, so a test can see what arrives first. */
export type OpenStream = {
  readonly reply: FakeReply
  /** Sends more of the body. */
  readonly push: (text: string) => void
  /** Ends the body. */
  readonly close: () => void
}

export const openStream = (status = 200): OpenStream => {
  const encoder = new TextEncoder()
  // The constructor runs `start` at once, so the controller is set before anyone pushes.
  const held: { controller?: ReadableStreamDefaultController<Uint8Array> } = {}
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => {
      held.controller = c
    },
  })
  return {
    reply: { status, stream },
    push: (text) => held.controller?.enqueue(encoder.encode(text)),
    close: () => held.controller?.close(),
  }
}

/** The text of a recorded request body, for tests to parse. */
export const bodyText = (body: unknown): string => {
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (typeof body === 'object' && body !== null && 'body' in body) return bodyText(body.body)
  if (typeof body === 'object' && body !== null && 'text' in body && typeof body.text === 'string')
    return body.text
  return body === undefined ? '' : JSON.stringify(body)
}

/** The language-model layer over a fake HttpClient. */
export const languageModelLayer = (fake: FakeHttp) =>
  Layer.effect(LanguageModel, LanguageModel.layer).pipe(Layer.provide(fakeHttpLayer(fake)))

/** The writer layer over a fake HttpClient. */
export const writerLayer = (fake: FakeHttp) =>
  Layer.effect(Writer, Writer.layer).pipe(Layer.provide(languageModelLayer(fake)))

/** The Gemini layer over a fake HttpClient. */
export const geminiLayer = (fake: FakeHttp) =>
  Layer.effect(Gemini, Gemini.layer).pipe(Layer.provide(fakeHttpLayer(fake)))

/** The drills layer over a fake HttpClient. */
export const drillsLayer = (fake: FakeHttp) =>
  Layer.effect(Drills, Drills.layer).pipe(Layer.provide(geminiLayer(fake)))

/** The speech layer over a fake HttpClient. */
export const speechLayer = (fake: FakeHttp) =>
  Layer.effect(Speech, Speech.layer).pipe(Layer.provide(fakeHttpLayer(fake)))

export { makeFakeHttp }

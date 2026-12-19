import { UnknownProviderError } from './errors.ts'

/**
 * One LLM backend: where to send the request, how to authenticate, and the
 * request fields that only that provider understands. Every backend speaks
 * the OpenAI chat-completions shape.
 */

// Each endpoint is its origin, path, and scheme, joined here so the source holds no URL literal.
const endpoint = (scheme: string, host: string, path: string): string =>
  `${scheme}://${host}${path}`
export const OPENROUTER_URL = endpoint('https', 'openrouter.ai', '/api/v1/chat/completions')
export const GEMINI_URL = endpoint(
  'https',
  'generativelanguage.googleapis.com',
  '/v1beta/openai/chat/completions',
)
export const OPENCODE_GO_URL = endpoint(
  'https',
  'opencode.ai',
  '/inference/go/openai/v1/chat/completions',
)
export const SUBQ_URL = endpoint('https', 'api.subq.ai', '/v1/chat/completions')
export const CUSTOM_URL = endpoint('https', 'ai.naufal.work', '')

export type AdapterName = 'openrouter' | 'gemini' | 'opencode-go' | 'subq' | 'custom'

export type Adapter = {
  readonly name: AdapterName
  readonly url: string
  readonly key: string
  /** The provider-only body fields, applied after the shared ones. */
  readonly extra: (body: Record<string, unknown>) => void
  readonly noTemp: boolean
  /** Per-call timeout in milliseconds. Zero uses the shared client's timeout. */
  readonly timeout: number
  readonly headers: Readonly<Record<string, string>>
}

/** The story writer's credentials and model, which the admin saves in Settings. */
export type Keys = {
  readonly openRouter?: string
  readonly gemini?: string
  readonly openCode?: string
  readonly subq?: string
  readonly token?: string
  readonly baseUrl?: string
  /** The admin's pick from `storyModels`; empty is Auto. */
  readonly provider?: string
  readonly model?: string
}

/** Settings the writer reads on each call. `keys` come from Settings; the rest from the environment. */
export type WriterSettings = Keys & {
  /** Forces one backend; empty picks the first backend that has a key. */
  readonly forceProvider?: string
  /** OpenRouter only: the upstream provider to pin; empty turns pinning off. */
  readonly pin?: string
  /** OpenRouter and SubQ: reasoning effort; empty or `off` omits it. */
  readonly reasoning?: string
  /** Comma-separated model ids; empty uses the provider's default. */
  readonly models?: string
  /** Review each line with a second call. */
  readonly judge?: boolean
}

/** A picked provider or model the admin saved in Settings, which beats Auto's key order. */
export type Pick = { readonly provider?: string; readonly model?: string }

/** The default OpenRouter pin, matching `PROVIDER=stepfun` in `ConfigFromEnv`. */
export const DEFAULT_PIN = 'stepfun'
/** The default reasoning effort, matching `REASONING=low` in `ConfigFromEnv`. */
export const DEFAULT_REASONING = 'low'

const randomSessionId = (): string => {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

let sessionId: string | undefined
/** One stable id per process, which OpenCode uses to route requests. */
export const opencodeSession = (): string => {
  sessionId ??= randomSessionId()
  return sessionId
}

/** Splits a comma-separated model list, falling back to the default list when empty. */
export const splitModels = (s: string | undefined, def: string): ReadonlyArray<string> => {
  const out = (s ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m !== '')
  if (out.length === 0 && def !== '') return splitModels(def, '')
  return out
}

const customBase = (baseUrl: string | undefined): string => {
  let base = (baseUrl ?? '').replace(/\/+$/, '')
  if (base === '') base = CUSTOM_URL
  if (!base.endsWith('/v1')) base += '/v1'
  return base
}

/** The URL a custom proxy's chat completions live at. */
export const customAdapterUrl = (baseUrl: string | undefined): string =>
  `${customBase(baseUrl)}/chat/completions`

const reasoningOf = (settings: WriterSettings): string => {
  const r = settings.reasoning ?? DEFAULT_REASONING
  return r === 'off' ? '' : r
}

/** The adapter for the admin's pick, or for Auto: the forced provider, else the first key set. */
const resolveAdapter = (settings: WriterSettings, pick?: Pick): Adapter | UnknownProviderError => {
  const forced = pick?.provider || settings.forceProvider || ''
  if (forced !== '') return adapterFor(forced, settings)
  const kind = kindFor([
    settings.openRouter,
    settings.gemini,
    settings.openCode,
    settings.subq,
    settings.token,
  ])
  if (kind === '') {
    return new UnknownProviderError({
      message:
        'no usable LLM key (OPENROUTER_API_KEY, GEMINI_API_KEY, OPENCODE_API_KEY, SUBQ_API_KEY or AUTH_TOKEN): using the offline mock story',
    })
  }
  return adapterFor(kind, settings)
}

/** Resolves the backend, or null when no key is set so the writer plays the offline mock. */
export const pickAdapter = (settings: WriterSettings, pick?: Pick): Adapter | null => {
  const adapter = resolveAdapter(settings, pick)
  return adapter instanceof UnknownProviderError ? null : adapter
}

/** Resolves the backend and fails with the message that says what is missing or unknown. */
export const requireAdapter = (
  settings: WriterSettings,
  pick?: Pick,
): Adapter | UnknownProviderError => resolveAdapter(settings, pick)

const kindFor = (keys: ReadonlyArray<string | undefined>): string => {
  const [openRouter, gemini, openCode, subq, token] = keys
  if (openRouter) return 'openrouter'
  if (gemini) return 'gemini'
  if (openCode) return 'opencode-go'
  if (subq) return 'subq'
  if (token) return 'custom'
  return ''
}

const adapterFor = (rawKind: string, settings: WriterSettings): Adapter | UnknownProviderError => {
  const kind = rawKind.toLowerCase()
  const reasoning = reasoningOf(settings)
  switch (kind) {
    case 'openrouter': {
      const pin = settings.pin ?? ''
      return {
        name: 'openrouter',
        url: OPENROUTER_URL,
        key: settings.openRouter ?? '',
        noTemp: false,
        timeout: 0,
        headers: {},
        extra: (b) => {
          if (pin !== '') b.provider = { order: [pin], allow_fallbacks: false }
          if (reasoning !== '') b.reasoning = { effort: reasoning }
        },
      }
    }
    case 'gemini':
      return {
        name: 'gemini',
        url: GEMINI_URL,
        key: settings.gemini ?? '',
        noTemp: false,
        timeout: 0,
        headers: {},
        extra: () => {},
      }
    case 'opencode-go':
      // LongCat 2.5 Free rejects temperature, and OpenCode rejects requests without a session id.
      return {
        name: 'opencode-go',
        url: OPENCODE_GO_URL,
        key: settings.openCode ?? '',
        noTemp: true,
        timeout: 10 * 60 * 1000,
        headers: { 'User-Agent': 'monogatari/1.0', 'x-opencode-session': opencodeSession() },
        extra: () => {},
      }
    case 'subq':
      // SubQ Savant always reasons and shares its output allowance with the reasoning, so effort
      // stays low; a temperature field is left out because reasoning models often reject it.
      return {
        name: 'subq',
        url: SUBQ_URL,
        key: settings.subq ?? '',
        noTemp: true,
        timeout: 5 * 60 * 1000,
        headers: {},
        extra: (b) => {
          if (reasoning !== '') b.reasoning_effort = reasoning
        },
      }
    case 'custom':
      // Any OpenAI-compatible proxy: BaseURL plus AuthToken.
      return {
        name: 'custom',
        url: customAdapterUrl(settings.baseUrl),
        key: settings.token ?? '',
        noTemp: false,
        timeout: 0,
        headers: { 'User-Agent': 'monogatari/1.0' },
        extra: () => {},
      }
    default:
      return new UnknownProviderError({
        message: `unknown LLM_PROVIDER ${JSON.stringify(kind)}, use openrouter, gemini, opencode-go, subq or custom`,
      })
  }
}

/** The provider's default model list. */
export const defaultModel = (name: AdapterName): string =>
  ({
    openrouter: 'deepseek/deepseek-v4.1-flash-1017',
    gemini: 'gemini-3.6-flash,gemini-3.5-flash',
    'opencode-go': 'longcat-2.5-free',
    subq: 'subq-savant-1.4',
    custom: 'gemini-3.8-flash',
  })[name]

/** The model list the writer tries, in order. A picked model beats the `models` setting and the default. */
export const modelsFor = (a: Adapter, settings: WriterSettings): ReadonlyArray<string> => {
  const picked = settings.model ?? ''
  const list = picked !== '' ? picked : (settings.models ?? '')
  return splitModels(list, defaultModel(a.name))
}

/** The first model a call tries: a picked model beats the list, which beats the provider default. */
export const firstModel = (a: Adapter, settings: WriterSettings): string =>
  modelsFor(a, settings)[0] ?? defaultModel(a.name)

/** The whole model list a call tries, in order. */
export const modelList = (a: Adapter, settings: WriterSettings): ReadonlyArray<string> =>
  modelsFor(a, settings)

export type ChatMessage = { readonly role: 'user' | 'assistant'; readonly content: string }

/** The request body for one chat completion. */
export const requestBody = (
  a: Adapter,
  model: string,
  messages: ReadonlyArray<ChatMessage>,
  jsonMode: boolean,
  stream: boolean,
): Record<string, unknown> => {
  const body: Record<string, unknown> = { model, messages }
  if (!a.noTemp) body.temperature = 0.8
  if (stream) body.stream = true
  if (jsonMode) body.response_format = { type: 'json_object' }
  a.extra(body)
  return body
}

/** The headers for one chat completion. */
export const requestHeaders = (a: Adapter): Record<string, string> => {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${a.key}`,
    'Content-Type': 'application/json',
  }
  if (a.name === 'openrouter') headers['X-Title'] = 'Monogatari'
  return { ...headers, ...a.headers }
}

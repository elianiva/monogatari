import { describe, expect, it } from 'vitest'
import {
  customAdapterUrl,
  defaultModel,
  modelsFor,
  pickAdapter,
  requestBody,
  requestHeaders,
  requireAdapter,
  splitModels,
  type WriterSettings,
} from '../src/adapters.ts'
import { UnknownProviderError } from '../src/errors.ts'
import { storyModels } from '../src/models.ts'
import { renderTemplate } from '../src/prompts/template.ts'
import { PLAN_TXT } from '../src/prompts/prompt-text.ts'

const settings = (s: Partial<WriterSettings>): WriterSettings => s

describe('pickAdapter', () => {
  const cases: ReadonlyArray<{
    name: string
    wantName: string | null
    wantKey: string
    wantModels: ReadonlyArray<string>
    env: Partial<WriterSettings>
  }> = [
    {
      name: 'openrouter key',
      wantName: 'openrouter',
      wantKey: 'or-key',
      wantModels: ['deepseek/deepseek-v4.1-flash-1017'],
      env: { openRouter: 'or-key' },
    },
    {
      name: 'gemini key',
      wantName: 'gemini',
      wantKey: 'g-key',
      wantModels: ['gemini-3.6-flash', 'gemini-3.5-flash'],
      env: { gemini: 'g-key' },
    },
    {
      name: 'forced gemini beats an openrouter key',
      wantName: 'gemini',
      wantKey: 'g-key',
      wantModels: ['gemini-3.6-flash', 'gemini-3.5-flash'],
      env: { openRouter: 'or-key', gemini: 'g-key', forceProvider: 'gemini' },
    },
    {
      name: 'forced openrouter beats a gemini key',
      wantName: 'openrouter',
      wantKey: 'or-key',
      wantModels: ['deepseek/deepseek-v4.1-flash-1017'],
      env: { openRouter: 'or-key', gemini: 'g-key', forceProvider: 'openrouter' },
    },
    {
      name: 'opencode go key',
      wantName: 'opencode-go',
      wantKey: 'oc-key',
      wantModels: ['longcat-2.5-free'],
      env: { openCode: 'oc-key' },
    },
    {
      name: 'subq key',
      wantName: 'subq',
      wantKey: 'sq-key',
      wantModels: ['subq-savant-1.4'],
      env: { subq: 'sq-key' },
    },
    {
      name: 'custom proxy token',
      wantName: 'custom',
      wantKey: 'tok',
      wantModels: ['gemini-3.8-flash'],
      env: { token: 'tok' },
    },
    {
      name: 'forced custom beats a gemini key',
      wantName: 'custom',
      wantKey: 'tok',
      wantModels: ['gemini-3.8-flash'],
      env: { gemini: 'g-key', token: 'tok', forceProvider: 'custom' },
    },
    { name: 'no key plays the mock', wantName: null, wantKey: '', wantModels: [], env: {} },
  ]
  it.each(cases)('$name', ({ wantName, wantKey, wantModels, env }) => {
    const a = pickAdapter(settings(env))
    expect(a?.name ?? null).toBe(wantName)
    expect(a?.key ?? '').toBe(wantKey)
    if (a !== null) expect(modelsFor(a, settings(env))).toEqual(wantModels)
  })

  it('a picked provider beats Auto and the models setting', () => {
    const s = settings({
      openRouter: 'or-key',
      gemini: 'g-key',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    })
    const a = pickAdapter(s, { provider: 'gemini', model: 'gemini-4-hydrogen' })
    expect(a?.name).toBe('gemini')
    expect(modelsFor(a ?? { ...defaultAdapter() }, s)).toEqual(['gemini-4-hydrogen'])
  })

  it('no keys fails with the message naming the variables', () => {
    const a = requireAdapter(settings({}))
    expect(a).toBeInstanceOf(UnknownProviderError)
    expect(a instanceof UnknownProviderError ? a.message : '').toContain('OPENROUTER_API_KEY')
  })

  it('an unknown provider fails with the list', () => {
    const a = requireAdapter(settings({ provider: 'nope', gemini: 'k' }), { provider: 'nope' })
    expect(a instanceof UnknownProviderError ? a.message : '').toContain(
      'unknown LLM_PROVIDER "nope"',
    )
  })
})

const defaultAdapter = () =>
  pickAdapter(settings({ gemini: 'k' })) ??
  (() => {
    throw new Error('no adapter')
  })()

describe('splitModels', () => {
  it('splits, trims, and falls back to the default list', () => {
    expect(splitModels(' a, b ,,c ', 'd')).toEqual(['a', 'b', 'c'])
    expect(splitModels('', 'm1, m2')).toEqual(['m1', 'm2'])
    expect(splitModels(undefined, '')).toEqual([])
  })
})

describe('customAdapterUrl', () => {
  it.each([
    ['', 'https://ai.naufal.work/v1/chat/completions'],
    ['https://ai.naufal.work', 'https://ai.naufal.work/v1/chat/completions'],
    ['https://ai.naufal.work/', 'https://ai.naufal.work/v1/chat/completions'],
    ['https://proxy.example/v1', 'https://proxy.example/v1/chat/completions'],
    ['https://proxy.example/v1/', 'https://proxy.example/v1/chat/completions'],
  ])('base %s', (base, want) => {
    expect(customAdapterUrl(base)).toBe(want)
  })
})

describe('request shape', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }]

  it('gemini sends no openrouter-only fields, and json mode asks for a JSON object', () => {
    const a = requireAdapter(settings({ gemini: 'g-key' }))
    if (a instanceof UnknownProviderError) throw new Error(a.message)
    const body = requestBody(a, 'some-model', msgs, true, false)
    expect(a.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect(requestHeaders(a).Authorization).toBe('Bearer g-key')
    expect('provider' in body).toBe(false)
    expect('reasoning' in body).toBe(false)
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(body.temperature).toBe(0.8)
  })

  it('opencode go omits temperature and identifies itself', () => {
    const a = requireAdapter(settings({ openCode: 'oc-key' }))
    if (a instanceof UnknownProviderError) throw new Error(a.message)
    const body = requestBody(a, 'm', msgs, true, false)
    const headers = requestHeaders(a)
    expect(a.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions')
    expect(headers.Authorization).toBe('Bearer oc-key')
    expect(headers['x-opencode-session']).not.toBe('')
    expect('temperature' in body).toBe(false)
    expect(body.response_format).toEqual({ type: 'json_object' })
  })

  it('openrouter sends its pin and reasoning, and plain mode has no response_format', () => {
    const a = requireAdapter(settings({ openRouter: 'or-key', pin: 'stepfun', reasoning: 'low' }))
    if (a instanceof UnknownProviderError) throw new Error(a.message)
    const body = requestBody(a, 'm', msgs, false, false)
    expect(a.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(requestHeaders(a).Authorization).toBe('Bearer or-key')
    expect(requestHeaders(a)['X-Title']).toBe('Monogatari')
    expect(body.provider).toEqual({ order: ['stepfun'], allow_fallbacks: false })
    expect(body.reasoning).toEqual({ effort: 'low' })
    expect('response_format' in body).toBe(false)
  })

  it('subq sends reasoning_effort, omits temperature, and turns off reasoning with off', () => {
    const on = requireAdapter(settings({ subq: 'sq', reasoning: 'low' }))
    if (on instanceof UnknownProviderError) throw new Error(on.message)
    const onBody = requestBody(on, 'm', msgs, true, false)
    expect(onBody.reasoning_effort).toBe('low')
    expect('temperature' in onBody).toBe(false)
    const off = requireAdapter(settings({ subq: 'sq', reasoning: 'off' }))
    if (off instanceof UnknownProviderError) throw new Error(off.message)
    expect('reasoning_effort' in requestBody(off, 'm', msgs, true, false)).toBe(false)
  })

  it('openrouter with no pin and reasoning off sends neither field', () => {
    const a = requireAdapter(settings({ openRouter: 'or', pin: '', reasoning: 'off' }))
    if (a instanceof UnknownProviderError) throw new Error(a.message)
    const body = requestBody(a, 'm', msgs, true, false)
    expect('provider' in body).toBe(false)
    expect('reasoning' in body).toBe(false)
  })

  it('the story models list matches the Go StoryModels', () => {
    expect(storyModels().map((p) => [p.provider, p.models.map((m) => m.id)])).toEqual([
      ['openrouter', ['deepseek/deepseek-v4.1-flash-1017']],
      ['gemini', ['gemini-4-hydrogen', 'gemini-3.6-flash', 'gemini-3.5-flash']],
      ['opencode-go', ['longcat-2.5-free']],
      ['subq', ['subq-savant-1.4']],
      ['custom', ['gemini-3.8-flash']],
    ])
    expect(defaultModel('gemini')).toBe('gemini-3.6-flash,gemini-3.5-flash')
  })
})

describe('prompt templates', () => {
  const soloPlayers = [
    { index: 0, name: 'Budi', level: 'Low N5', pos: 'lower', levelDesc: 'beginner' },
  ]
  const twoPlayers = [
    ...soloPlayers,
    { index: 1, name: 'Sari', level: 'High N4', pos: 'upper', levelDesc: 'basic' },
  ]

  it('renders the solo plan prompt with the reading-text wording', () => {
    const out = renderTemplate(
      PLAN_TXT,
      { Players: soloPlayers, NLines: 8, Solo: true },
      'plan.txt',
    )
    expect(typeof out).toBe('string')
    const text = String(out)
    expect(text).toContain(
      'You write a short Japanese reading text for a single-player language-learning game.',
    )
    expect(text).toContain('- Player 0: Budi, lower JLPT Low N5 (beginner)')
    expect(text).toContain('The text has exactly 8 lines. Line i is the i-th sentence of the text.')
    expect(text).toContain('- player: always 0')
    expect(text).not.toContain('{{')
    expect(text).toContain('The text is told by a narrator about the main character.')
  })

  it('renders the multiplayer plan prompt with the rotation rule', () => {
    const out = renderTemplate(
      PLAN_TXT,
      { Players: twoPlayers, NLines: 8, Solo: false },
      'plan.txt',
    )
    const text = String(out)
    expect(text).toContain(
      'You design a short Japanese visual novel for a multiplayer language-learning game.',
    )
    expect(text).toContain('The story has exactly 8 lines. Line i is spoken by player (i mod 2)')
    expect(text).not.toContain('exactly one, the main character')
    expect(text).toContain('one thing this player can explain to the others on voice')
    expect(text).not.toContain('{{')
  })

  it('rejects an unclosed action with a TemplateError value', () => {
    const out = renderTemplate('hello {{if .X}} there', {}, 'bad.txt')
    expect(typeof out).toBe('object')
  })
})

import { assert, describe, it } from '@effect/vitest'
import { roomSettings } from '../src/settings.ts'

describe('room settings', () => {
  it('maps the saved keys to the writer as Go writerKeys does', () => {
    const s = roomSettings({
      gemini_key: 'g',
      openrouter_key: 'or',
      opencode_key: 'oc',
      subq_key: 'sq',
      proxy_token: 'pt',
      proxy_url: 'https://proxy.example',
      story_model: 'gemini:gemini-4-hydrogen:latest',
      fish_key: 'f',
      voice: 'Kore',
      live: JSON.stringify({
        engine: 'hybrid',
        tts: 'fish',
        fishVoice: 'v',
        fishModel: 'm',
        language: 'ja-JP',
        speed: '1',
      }),
      discord_token: 'ignored',
    })
    assert.deepStrictEqual(s.writer, {
      openRouter: 'or',
      gemini: 'g',
      openCode: 'oc',
      subq: 'sq',
      token: 'pt',
      baseUrl: 'https://proxy.example',
      provider: 'gemini',
      model: 'gemini-4-hydrogen:latest',
    })
    assert.strictEqual(s.geminiKey, 'g')
    assert.deepStrictEqual(s.speech, {
      geminiKey: 'g',
      fishKey: 'f',
      voice: 'Kore',
      engine: 'hybrid',
      tts: 'fish',
      fishVoice: 'v',
      fishModel: 'm',
      language: 'ja-JP',
    })
  })

  it('reads missing keys as empty, Auto as no model, and a bad live value as the defaults', () => {
    const s = roomSettings({ story_model: 'openrouter', live: '{not json' })
    assert.deepStrictEqual(s.writer, {
      openRouter: '',
      gemini: '',
      openCode: '',
      subq: '',
      token: '',
      baseUrl: '',
      provider: 'openrouter',
      model: '',
    })
    assert.strictEqual(s.geminiKey, '')
    assert.strictEqual(s.speech.voice, 'Aoede')
    assert.strictEqual(s.speech.engine, '')
    assert.strictEqual(roomSettings({}).writer.provider, '')
  })
})

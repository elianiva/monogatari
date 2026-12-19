import { beforeEach, describe, expect, it, layer } from '@effect/vitest'
import { Effect } from 'effect'
import {
  Drills,
  cardSecs,
  drillKind,
  drillPromptCount,
  drillSecs,
  reproSecs,
  wavSecs,
} from '../src/drill/drill.ts'
import { Gemini, judgePronunciation } from '../src/speech/gemini.ts'
import {
  Speech,
  fishBody,
  geminiTtsBody,
  ssePcm,
  usesFish,
  voiceConfig,
  wavFile,
} from '../src/speech/speech.ts'
import { makeFakeHttp, drillsLayer, geminiLayer, speechLayer } from './harness.ts'

const line = {
  chunks: [
    [{ text: '今日', reading: 'きょう' }, { text: 'は' }],
    [{ text: '雨', reading: 'あめ' }, { text: 'が' }],
    [{ text: '降', reading: 'ふ' }, { text: 'っています' }],
  ],
  acceptedOrders: [[0, 1, 2]],
  english: 'It rains today.',
  quiz: { question: 'q', options: ['a', 'b', 'c', 'd'], answer: 0, explanation: 'x' },
}

const geminiReply = (json: unknown) => ({
  status: 200,
  body: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(json) }] } }] }),
})

describe('judgePronunciation', () => {
  const fake = makeFakeHttp()
  beforeEach(() => {
    fake.requests.length = 0
    fake.queue.length = 0
  })

  layer(geminiLayer(fake))(
    'returns the unchecked verdict without a key and makes no request',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const gemini = yield* Gemini
          const p = yield* judgePronunciation(
            gemini,
            '',
            line,
            'N5',
            'lower',
            new Uint8Array([1, 2]),
          )
          expect(p.checked).toBe(false)
          expect(p.summary).toBe('No Gemini key is set, so no one checked your reading.')
          expect(fake.requests).toHaveLength(0)
        }),
      )
    },
  )

  layer(geminiLayer(fake))(
    'sends the wav inline to Hydrogen with low thinking, clamps the score, and keeps three tips',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.reply(
            geminiReply({
              score: 150,
              heard: 'きょうはあめがふっています',
              summary: 'Good.',
              tips: [
                { part: 'a', note: '1' },
                { part: 'b', note: '2' },
                { part: 'c', note: '3' },
                { part: 'd', note: '4' },
              ],
            }),
          )
          const gemini = yield* Gemini
          const p = yield* judgePronunciation(
            gemini,
            'k',
            line,
            'N5',
            'lower',
            new Uint8Array([1, 2, 3]),
          )
          expect(p).toEqual({
            score: 100,
            heard: 'きょうはあめがふっています',
            summary: 'Good.',
            tips: [
              { part: 'a', note: '1' },
              { part: 'b', note: '2' },
              { part: 'c', note: '3' },
            ],
            checked: true,
          })
          const req = fake.requests[0]
          expect(req?.url).toContain('gemini-4-hydrogen:generateContent')
          expect(req?.url).toContain('key=k')
          const body = JSON.parse(req?.body ?? '{}')
          expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' })
          expect(body.generationConfig.responseMimeType).toBe('application/json')
          expect(body.contents[0].parts[0].text).toContain('The sentence: 今日は雨が降っています')
          expect(body.contents[0].parts[0].text).toContain(
            'Its reading in kana: きょうはあめがふっています',
          )
          expect(body.contents[0].parts[1].inlineData).toEqual({
            mimeType: 'audio/wav',
            data: 'AQID',
          })
        }),
      )
    },
  )

  layer(geminiLayer(fake))('tries twice, then returns the unchecked verdict', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.status(500, 'down')
        fake.reply(geminiReply({ score: 50, heard: '', summary: '', tips: [] }))
        const gemini = yield* Gemini
        const p = yield* judgePronunciation(gemini, 'k', line, 'N5', 'lower', new Uint8Array([1]))
        expect(fake.requests).toHaveLength(2)
        expect(p.checked).toBe(false)
        expect(p.summary).toBe('No one could check your reading this time.')
      }),
    )
  })
})

describe('drill helpers', () => {
  it('lists the five kinds and the times', () => {
    expect(drillKind('talk')?.name).toBe('Talk')
    expect(drillKind('nope')).toBeUndefined()
    expect(drillPromptCount('talk')).toBe(1)
    expect(drillPromptCount('pressure')).toBe(1)
    expect(drillPromptCount('quick')).toBe(6)
    expect(drillPromptCount('repro')).toBe(3)
    expect(drillSecs('talk', 0, 30, 1)).toEqual([30])
    expect(drillSecs('pressure', 0, 0, 1)).toEqual([90, 60, 40])
    // Card time: 12, 11, 9, 8, 6 from N5 to N1, plus 2 for register.
    expect([0, 3, 6, 9, 12].map((lv) => cardSecs('quick', lv))).toEqual([12, 11, 9, 8, 6])
    expect(cardSecs('register', 0)).toBe(14)
    // 24 kHz 16-bit mono: byte rate 48000, so 96000 bytes of audio is 2 seconds.
    const wav = new Uint8Array(44 + 96000)
    wav[28] = 0x80
    wav[29] = 0xbb
    expect(wavSecs(wav)).toBe(2)
    expect(reproSecs(2)).toBe(7)
    expect(wavSecs(new Uint8Array(44))).toBe(0)
  })
})

describe('Drills', () => {
  const fake = makeFakeHttp()
  beforeEach(() => {
    fake.requests.length = 0
    fake.queue.length = 0
  })

  layer(drillsLayer(fake))(
    'asks for one prompt for talk, retries when too few come back, and returns the first one',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.reply(geminiReply({ items: [{ prompt: '', reading: '', hint: '', model: '' }] }))
          fake.reply(
            geminiReply({
              items: [
                { prompt: 'P', reading: 'r', hint: 'h', model: 'm' },
                { prompt: 'extra', reading: '', hint: '', model: '' },
              ],
            }),
          )
          const drills = yield* Drills
          const items = yield* drills.prompts('k', 'talk', 4)
          expect(items).toEqual([{ prompt: 'P', reading: 'r', hint: 'h', model: 'm' }])
          expect(fake.requests).toHaveLength(2)
          const body = JSON.parse(fake.requests[0]?.body ?? '{}')
          expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' })
          expect(body.contents[0].parts[0].text).toContain(
            'Write 1 topic the learner talks about alone',
          )
          expect(body.contents[0].parts[0].text).toContain('JLPT N4 (middle): basic')
        }),
      )
    },
  )

  layer(drillsLayer(fake))(
    'grades a pressure set, clamps the scores, and points mistakes at 0-based clips',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.reply(
            geminiReply({
              score: 104,
              verdict: 'Solid.',
              grammar: 12,
              vocabulary: -1,
              fluency: 7,
              pronunciation: 8,
              task: 6,
              answers: [
                { heard: 'a', better: 'b' },
                { heard: 'c', better: 'd' },
                { heard: '', better: 'e' },
              ],
              mistakes: [
                { item: 1, kind: 'particle', said: 'を', fix: 'が', why: 'subject' },
                { item: 9, kind: 'word', said: 'x', fix: 'y', why: 'z' },
                { item: 2, kind: 'word', said: 'x', fix: '', why: 'dropped' },
              ],
              next: 'Drill particles.',
            }),
          )
          const drills = yield* Drills
          const wav = new Uint8Array(44 + 10)
          const grade = yield* drills.grade('k', {
            kind: 'pressure',
            level: 4,
            items: [{ prompt: '話題', hint: '' }],
            clips: [
              { wav, secs: 90, spoke: 20 },
              { wav, secs: 60, spoke: 15 },
              { wav, secs: 40, spoke: 12 },
            ],
          })
          expect(grade.score).toBe(100)
          expect([grade.grammar, grade.vocabulary, grade.fluency]).toEqual([10, 0, 7])
          expect(grade.answers).toHaveLength(3)
          expect(grade.mistakes.map((m) => m.item)).toEqual([0, 2])
          const body = JSON.parse(fake.requests[0]?.body ?? '{}')
          expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium' })
          const text = body.contents[0].parts[0].text
          expect(text).toContain('The drill: Pressure set.')
          expect(text).toContain(
            'Clip 1 (round 1 of 3): 90 seconds allowed, about 20 seconds recorded.',
          )
          expect(text).toContain('  Prompt: 話題')
          expect(text).toContain('This is the 4/3/2 drill')
          // Three clips: text prompt, then a label and the wav for each clip.
          expect(body.contents[0].parts).toHaveLength(1 + 3 * 2)
          expect(body.contents[0].parts[1].text).toBe('Clip 1:')
          expect(body.contents[0].parts[2].inlineData.mimeType).toBe('audio/wav')
        }),
      )
    },
  )

  layer(drillsLayer(fake))(
    'rejects a grade with the wrong number of answers, tries twice, and fails with GeminiError',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.reply(
            geminiReply({
              score: 1,
              verdict: 'v',
              grammar: 1,
              vocabulary: 1,
              fluency: 1,
              pronunciation: 1,
              task: 1,
              answers: [],
              mistakes: [],
              next: '',
            }),
          )
          fake.status(500, 'down')
          const drills = yield* Drills
          const res = yield* drills
            .grade('k', {
              kind: 'talk',
              level: 0,
              items: [{ prompt: 'p', hint: '' }],
              clips: [{ wav: new Uint8Array(44), secs: 30, spoke: 1 }],
            })
            .pipe(Effect.result)
          expect(fake.requests).toHaveLength(2)
          expect(res._tag).toBe('Failure')
          if (res._tag === 'Failure') expect(res.failure._tag).toBe('GeminiError')
        }),
      )
    },
  )
})

describe('Speech', () => {
  const fake = makeFakeHttp()
  beforeEach(() => {
    fake.requests.length = 0
    fake.queue.length = 0
  })

  layer(speechLayer(fake))(
    'uses Fish when the hybrid engine picks it, and wraps the PCM in a 24 kHz WAV',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.reply({ status: 200, bytes: new Uint8Array([1, 2, 3, 4]) })
          const speech = yield* Speech
          const wav = yield* speech.say(
            { engine: 'hybrid', tts: 'fish', fishKey: 'fk', geminiKey: 'gk' },
            'こんにちは',
          )
          expect(wav.length).toBe(44 + 4)
          expect(new TextDecoder().decode(wav.slice(0, 4))).toBe('RIFF')
          expect(new DataView(wav.buffer).getUint32(24, true)).toBe(24000)
          const req = fake.requests[0]
          expect(req?.url).toBe('https://api.fish.audio/v1/tts')
          expect(req?.headers.authorization).toBe('Bearer fk')
          expect(req?.headers.model).toBe('s3-pro')
          expect(JSON.parse(req?.body ?? '{}')).toEqual({
            text: 'こんにちは',
            reference_id: '5161d41404314212af1254556477c17d',
            format: 'pcm',
            sample_rate: 24000,
            latency: 'balanced',
          })
        }),
      )
    },
  )

  layer(speechLayer(fake))(
    'falls back to Gemini TTS when Fish fails, reading the streamed PCM',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.status(500, 'fish down')
          const pcm = btoa(String.fromCharCode(9, 9))
          fake.reply({
            status: 200,
            body: `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: pcm } }] } }] })}\n\ndata: [DONE]\n`,
          })
          const speech = yield* Speech
          const wav = yield* speech.say(
            {
              engine: 'hybrid',
              tts: 'fish',
              fishKey: 'fk',
              geminiKey: 'gk',
              voice: 'ja-jp-tutor-1',
              language: 'ja-JP',
            },
            'こんにちは',
          )
          expect(wav.length).toBe(44 + 2)
          expect(fake.requests).toHaveLength(2)
          const gem = fake.requests[1]
          expect(gem?.url).toContain('gemini-3.8-flash-lite-tts:streamGenerateContent')
          const body = JSON.parse(gem?.body ?? '{}')
          expect(body.generationConfig).toEqual({
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { voice: 'ja-jp-tutor-1' }, languageCode: 'ja-JP' },
          })
        }),
      )
    },
  )

  layer(speechLayer(fake))(
    'fails with NoSpeechKeyError when no Gemini key is set and Fish is not used',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const speech = yield* Speech
          const res = yield* speech.say({ fishKey: 'fk', tts: 'fish' }, 'x').pipe(Effect.result)
          expect(res._tag === 'Failure' && res.failure._tag).toBe('NoSpeechKeyError')
          expect(fake.requests).toHaveLength(0)
        }),
      )
    },
  )

  layer(speechLayer(fake))('fails with NoAudioError when Gemini sends no audio', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.reply({
          status: 200,
          body: 'data: {"candidates":[{"content":{"parts":[{"text":"no"}]}}]}\n',
        })
        const speech = yield* Speech
        const res = yield* speech.say({ geminiKey: 'gk' }, 'x').pipe(Effect.result)
        expect(res._tag === 'Failure' && res.failure._tag).toBe('NoAudioError')
      }),
    )
  })
})

describe('speech helpers', () => {
  it('builds bodies and the voice config', () => {
    expect(fishBody('t', 'v').format).toBe('pcm')
    expect(voiceConfig('ja-jp-tutor-1')).toEqual({ voice: 'ja-jp-tutor-1' })
    expect(voiceConfig('Kore')).toEqual({ prebuiltVoiceConfig: { voiceName: 'Kore' } })
    expect(geminiTtsBody('hi', { voice: 'Kore' })).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
      },
    })
    expect(usesFish({ engine: 'hybrid', tts: 'fish', fishKey: 'k' })).toBe(true)
    expect(usesFish({ engine: 'live', tts: 'fish', fishKey: 'k' })).toBe(false)
    expect(usesFish({ engine: 'hybrid', tts: 'fish' })).toBe(false)
    expect(ssePcm('data: not json\n').length).toBe(0)
    expect(wavFile(new Uint8Array(0), 24000).length).toBe(44)
  })
})

import { beforeEach, describe, expect, layer } from '@effect/vitest'
import { Duration, Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Writer } from '../src/story/writer.ts'
import { LanguageModel } from '../src/language-model.ts'
import type { PlayerInfo, ScriptEntry } from '../src/story/writer.ts'
import { mockLine } from '../src/story/mock.ts'
import { makeFakeHttp, openStream, writerLayer, languageModelLayer } from './harness.ts'

const players: ReadonlyArray<PlayerInfo> = [
  { index: 0, name: 'Budi', level: 'Low N5', pos: 'lower', levelDesc: 'beginner' },
]
const gemini = { gemini: 'g-key', model: 'gemini-3.6-flash' }

// The replies below are in the exact shape plan.txt and line.txt ask for (Go's json tags).
const planJSON = {
  scenario: { title: 'カフェ', setting: 'A café.', premise: 'Friends meet.', mood: 'calm' },
  characters: [
    { player: 0, name: 'ハル', emoji: '', personality: 'kind', speech_style: 'casual polite' },
    { player: 1, name: 'ミオ', emoji: '🐼', personality: 'calm', speech_style: 'polite' },
  ],
  briefings: [
    {
      player: 0,
      reading: '雨[あめ]です。',
      reading_en: 'It rains.',
      goal: 'g',
      teach: 't',
      words: [],
    },
    { player: 1, reading: 'b', reading_en: 'b', goal: 'g', teach: 't', words: [] },
  ],
  line_plan: [
    { index: 0, player: 0, beat: 'A rainy day begins.', grammar: 'が', mood: 'calm' },
    { index: 1, player: 1, beat: 'A friend arrives.', grammar: 'と', mood: 'weird' },
  ],
}

const lineJSON = {
  chunks: [[{ t: '今日', r: 'きょう' }, { t: 'は' }], [{ t: '雨', r: 'あめ' }], [{ t: 'です' }]],
  accepted_orders: [
    [0, 1, 2],
    [1, 0, 2],
    [0, 2, 1],
  ],
  english: 'It rains today.',
  quiz: { question: 'q', options: ['a', 'b', 'c', 'd'], answer: 1, explanation: 'why' },
}

/**
 * One SSE event of a streamed chat completion, in the envelope OpenRouter sends
 * (`chat.completion.chunk`, one choice with a `delta`).
 */
const sseEvent = (content: string): string =>
  `data: ${JSON.stringify({
    id: 'gen-1766130000-a1b2c3',
    provider: 'StepFun',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    object: 'chat.completion.chunk',
    created: 1766130000,
    choices: [
      { index: 0, delta: { role: 'assistant', content }, finish_reason: null, logprobs: null },
    ],
  })}\n\n`

/** A whole streamed reply: a keep-alive comment, the role event, the pieces, the finish event, and `[DONE]`. */
const sseBody = (pieces: ReadonlyArray<string>): string =>
  [
    ': OPENROUTER PROCESSING\n\n',
    sseEvent(''),
    ...pieces.map(sseEvent),
    `data: ${JSON.stringify({ id: 'gen-1766130000-a1b2c3', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 640, total_tokens: 1840 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('')

const fake = makeFakeHttp()
beforeEach(() => {
  fake.requests.length = 0
  fake.queue.length = 0
})

describe('Writer.plan', () => {
  layer(writerLayer(fake))('plays the offline mock without a key and makes no request', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        const writer = yield* Writer
        const plan = yield* writer.plan({}, players, 8)
        expect(plan.scenario.title).toBe('雨の日のカフェ')
        expect(plan.linePlan).toHaveLength(8)
        expect(fake.requests).toHaveLength(0)
      }),
    )
  })

  layer(writerLayer(fake))(
    'retries on an HTTP error and a rejected plan, sending the rejection back',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          // Attempt 1: HTTP 500, attempt 2: bad JSON, attempt 3: plan too short, attempt 4: good.
          fake.status(500, 'upstream down')
          fake.chat('not json')
          fake.chat(JSON.stringify({ ...planJSON, line_plan: [planJSON.line_plan[0]] }))
          fake.chat(JSON.stringify(planJSON))
          const writer = yield* Writer
          const fiber = yield* Effect.forkChild(
            writer.plan({ ...gemini, models: 'gemini-3.6-flash,gemini-3.5-flash' }, players, 2),
          )
          yield* TestClock.adjust(Duration.seconds(60))
          const plan = yield* Fiber.join(fiber)
          expect(plan.characters).toHaveLength(1)
          expect(plan.characters[0]?.emoji).toBe('🙂')
          expect(plan.linePlan[1]?.mood).toBe('calm')
          // The wire's snake_case fields land in the domain's camelCase ones.
          expect(plan.characters[0]?.speechStyle).toBe('casual polite')
          expect(plan.briefings[0]?.readingEn).toBe('It rains.')
          expect(plan.linePlan[0]?.beat).toBe('A rainy day begins.')
          expect(fake.requests).toHaveLength(4)
          // A picked model beats the list, so every attempt asks for it.
          const models = fake.requests.map((r) => JSON.parse(r.body).model)
          expect(models).toEqual([
            'gemini-3.6-flash',
            'gemini-3.6-flash',
            'gemini-3.6-flash',
            'gemini-3.6-flash',
          ])
          // A rejected reply sends the rejection back as a second user message; an HTTP failure clears it.
          const third = JSON.parse(fake.requests[2]?.body ?? '{}')
          expect(third.messages).toHaveLength(2)
          expect(third.messages[1].content).toContain(
            'Your previous JSON was rejected: invalid JSON',
          )
          expect(JSON.parse(fake.requests[1]?.body ?? '{}').messages).toHaveLength(1)
        }),
      )
    },
  )

  layer(writerLayer(fake))('fails with GenerateError after four bad attempts', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        for (let i = 0; i < 4; i++) fake.status(500, 'down')
        const writer = yield* Writer
        const fiber = yield* Effect.forkChild(Effect.exit(writer.plan(gemini, players, 2)))
        yield* TestClock.adjust(Duration.seconds(60))
        const exit = yield* Fiber.join(fiber)
        expect(exit._tag).toBe('Failure')
        expect(fake.requests).toHaveLength(4)
      }),
    )
  })

  layer(writerLayer(fake))(
    'falls back to plain mode when the model rejects JSON mode with 400, and remembers it',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.status(400, 'response_format is not supported')
          fake.chat(JSON.stringify(planJSON))
          fake.chat(JSON.stringify(planJSON))
          const writer = yield* Writer
          yield* writer.plan({ ...gemini, model: 'm1' }, players, 2)
          expect(fake.requests).toHaveLength(2)
          expect(JSON.parse(fake.requests[0]?.body ?? '{}').response_format).toEqual({
            type: 'json_object',
          })
          expect('response_format' in JSON.parse(fake.requests[1]?.body ?? '{}')).toBe(false)
          // The next call goes straight to plain mode.
          yield* writer.plan({ ...gemini, model: 'm1' }, players, 2)
          expect(fake.requests).toHaveLength(3)
          expect('response_format' in JSON.parse(fake.requests[2]?.body ?? '{}')).toBe(false)
        }),
      )
    },
  )
})

describe('Writer.line', () => {
  const plan = {
    scenario: { title: 't', setting: 's', premise: 'p', mood: 'calm' },
    characters: [
      { player: 0, name: 'ハル', emoji: '🦊', personality: 'kind', speechStyle: 'polite' },
    ],
    briefings: [],
    linePlan: [{ index: 0, player: 0, beat: 'b', grammar: 'g', mood: 'calm' }],
  }

  layer(writerLayer(fake))(
    'accepts a good line, checks it, and asks for the right model with the prompt',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.chat(JSON.stringify(lineJSON))
          const writer = yield* Writer
          const d = yield* writer.line(
            { ...gemini, model: 'gemini-4-hydrogen' },
            plan,
            players,
            0,
            [],
          )
          // checkLine drops the order that moves the last chunk, and adds the punctuation-free check.
          expect(d.acceptedOrders).toEqual([
            [0, 1, 2],
            [1, 0, 2],
          ])
          // `{t, r}` segments become `{text, reading}`; a kana segment has no reading.
          expect(d.chunks[0]).toEqual([{ text: '今日', reading: 'きょう' }, { text: 'は' }])
          expect(d.english).toBe('It rains today.')
          // The sentence "今日は雨です" has no final punctuation; the line's last chunk was extended with 。 by checkLine.
          const req = JSON.parse(fake.requests[0]?.body ?? '{}')
          expect(req.model).toBe('gemini-4-hydrogen')
          expect(req.messages[0].content).toContain('Learner level: lower JLPT N5')
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'rejects a line with a kanji chunk that has no furigana and retries',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.chat(
            JSON.stringify({
              ...lineJSON,
              chunks: [[{ t: '雨' }], [{ t: 'が' }], [{ t: 'です' }]],
            }),
          )
          fake.chat(JSON.stringify(lineJSON))
          const writer = yield* Writer
          yield* writer.line(gemini, plan, players, 0, [])
          expect(fake.requests).toHaveLength(2)
          const second = JSON.parse(fake.requests[1]?.body ?? '{}')
          expect(second.messages[1]?.content ?? '').toContain('has kanji but no furigana')
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'runs the judge when judge is on, rejects an unnatural line, and drops bad orders',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const reply = (body: unknown) => fake.chat(JSON.stringify(body))
          // First write: the judge says the line is unnatural. Retry: the judge accepts it and drops order 1.
          reply(lineJSON)
          reply({
            natural: false,
            answer_ok: true,
            bad_orders: [],
            narration: false,
            note: 'weird',
          })
          reply(lineJSON)
          reply({ natural: true, answer_ok: true, bad_orders: [1], narration: false, note: '' })
          const writer = yield* Writer
          const d = yield* writer.line({ ...gemini, judge: true }, plan, players, 0, [])
          expect(d.acceptedOrders).toEqual([[0, 1, 2]])
          // The judge prompt goes to the first model, with JSON mode.
          const judge = JSON.parse(fake.requests[1]?.body ?? '{}')
          expect(judge.messages[0].content).toContain(
            'You review one line of a Japanese learning game.',
          )
          expect(judge.messages[0].content).toContain('narration')
          expect(judge.response_format).toEqual({ type: 'json_object' })
        }),
      )
    },
  )
})

describe('Writer.exercises', () => {
  const g = {
    id: 'n4-x',
    level: 'N4' as const,
    pattern: '〜てしまう',
    meaning: 'finish completely',
    form: 'V-te',
  }

  layer(writerLayer(fake))(
    'checks each choice, verifies it with the judge, and keeps only verified items',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const good = {
            sentence: '宿題[しゅくだい]をして＿＿。',
            options: ['しまう', 'しまった', 'しまい', 'しまえ'],
            answer: 0,
            english: 'I will finish the homework.',
            explanation: 'てしまう finishes it.',
          }
          const bad = { ...good, sentence: 'no blank here' }
          fake.chat(JSON.stringify({ items: [good, bad] }))
          fake.chat(JSON.stringify({ correct: [0], uses_grammar: true, note: '' }))
          const writer = yield* Writer
          const items = yield* writer.exercises(
            { ...gemini, judge: true },
            g,
            'Low N4',
            'choice',
            1,
          )
          expect(items).toHaveLength(1)
          expect(items[0]?._tag).toBe('Choice')
          expect(items[0]?.level).toBe('Low N4')
          // Batch size is clamped to at least 4 and at most 8.
          expect(JSON.parse(fake.requests[0]?.body ?? '{}').messages[0].content).toContain(
            'Write 4 different questions',
          )
          // The check prompt asks about the option marked.
          expect(JSON.parse(fake.requests[1]?.body ?? '{}').messages[0].content).toContain(
            'Marked correct: 0',
          )
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    "lists the pool's existing questions in the prompt so the model avoids repeats",
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const write = {
            stem: '宿題[しゅくだい]を',
            task: 'Say you finished it.',
            model: '宿題[しゅくだい]をしてしまいました。',
            english: 'I finished my homework.',
          }
          const existing = [
            {
              _tag: 'Write' as const,
              id: 'w1',
              stem: '  手紙[てがみ]を ',
              task: 't',
              model: 'm',
              english: 'e',
              level: 'Low N4',
            },
            {
              _tag: 'Choice' as const,
              id: 'c1',
              sentence: 'ケーキを全部[ぜんぶ]食[た]べて＿＿。',
              options: ['しまった', 'しまう', 'しまい', 'しまえ'],
              answer: 0,
              english: 'e',
              explanation: 'x',
              level: 'Low N4',
            },
          ]
          fake.chat(JSON.stringify({ items: [write] }))
          fake.chat(JSON.stringify({ items: [write] }))
          const writer = yield* Writer
          yield* writer.exercises(gemini, g, 'Low N4', 'write', 1, existing)
          // Go lists each one as strings.TrimSpace(e.Sentence + e.Stem), one per line.
          const prompt: string = JSON.parse(fake.requests[0]?.body ?? '{}').messages[0].content
          expect(prompt).toContain(
            'Prompts that already exist. Do not repeat them:\n- 手紙[てがみ]を\n- ケーキを全部[ぜんぶ]食[た]べて＿＿。\n',
          )
          // With no existing questions the section is left out.
          yield* writer.exercises(gemini, g, 'Low N4', 'write', 1)
          const plain: string = JSON.parse(fake.requests[1]?.body ?? '{}').messages[0].content
          expect(plain).not.toContain('already exist')
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'rejects a choice whose reviewer finds a different correct option',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const good = {
            sentence: '宿題[しゅくだい]をして＿＿。',
            options: ['しまう', 'しまった', 'しまい', 'しまえ'],
            answer: 0,
            english: 'e',
            explanation: 'x',
          }
          fake.chat(JSON.stringify({ items: [good] }))
          fake.chat(JSON.stringify({ correct: [0, 1], uses_grammar: true, note: 'two work' }))
          const writer = yield* Writer
          const items = yield* writer.exercises(
            { ...gemini, judge: true },
            g,
            'Low N4',
            'choice',
            4,
          )
          expect(items).toHaveLength(0)
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'keeps a choice when the reviewer call fails: the review is advisory',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const good = {
            sentence: '宿題[しゅくだい]をして＿＿。',
            options: ['しまう', 'しまった', 'しまい', 'しまえ'],
            answer: 0,
            english: 'e',
            explanation: 'x',
          }
          fake.chat(JSON.stringify({ items: [good] }))
          fake.status(500, 'down')
          const writer = yield* Writer
          const items = yield* writer.exercises(
            { ...gemini, judge: true },
            g,
            'Low N4',
            'choice',
            4,
          )
          expect(items).toHaveLength(1)
        }),
      )
    },
  )

  layer(writerLayer(fake))('writes exercises and plays the mock without a key', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        const writer = yield* Writer
        const items = yield* writer.exercises({}, g, 'Low N4', 'write', 2)
        expect(items.map((e) => e._tag)).toEqual(['Write', 'Write'])
        expect(items[0]?.id).toBe('mock-write-0')
      }),
    )
  })
})

describe('Writer.judgeWrite', () => {
  const g = { id: 'n4-x', level: 'N4' as const, pattern: '〜てしまう', meaning: 'm', form: 'f' }
  const e = {
    _tag: 'Write' as const,
    id: 'id',
    stem: '宿題[しゅくだい]は',
    task: 'Say what you did.',
    model: '宿題[しゅくだい]はしてしまいました。',
    english: 'I finished the homework.',
    level: 'Low N4',
  }

  layer(writerLayer(fake))('returns the checked verdict from the model', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.chat(
          JSON.stringify({
            ok: false,
            fixed: '宿題[しゅくだい]はしてしまいました。',
            feedback: 'Use てしまう.',
          }),
        )
        const writer = yield* Writer
        const v = yield* writer.judgeWrite(gemini, g, e, 'してしまいました')
        expect(v).toEqual({
          ok: false,
          fixed: '宿題[しゅくだい]はしてしまいました。',
          feedback: 'Use てしまう.',
          checked: true,
        })
      }),
    )
  })

  layer(writerLayer(fake))('returns the unchecked verdict when the model fails twice', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.status(500, 'down')
        fake.chat(JSON.stringify({ ok: true, fixed: '', feedback: '' }))
        const writer = yield* Writer
        const v = yield* writer.judgeWrite(gemini, g, e, 'x')
        expect(v.checked).toBe(false)
        expect(v.feedback).toBe('No one could check this answer. Compare it with the model answer.')
      }),
    )
  })

  layer(writerLayer(fake))('plays the offline mock without a key', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        const writer = yield* Writer
        const v = yield* writer.judgeWrite({}, g, e, 'x')
        expect(v.feedback).toContain('Offline mock')
      }),
    )
  })
})

describe('LanguageModel.chat', () => {
  layer(languageModelLayer(fake))('reports an OpenAI error object as a ChatError', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.json(200, { error: { message: 'bad model' } })
        const llm = yield* LanguageModel
        const res = yield* llm
          .chat(gemini, 'm', [{ role: 'user', content: 'hi' }], true)
          .pipe(Effect.result)
        expect(res._tag).toBe('Failure')
        if (res._tag === 'Failure') expect(res.failure._tag).toBe('ChatError')
      }),
    )
  })

  layer(languageModelLayer(fake))(
    'reports a non-200 status as an ApiError with the first 300 characters',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.status(429, 'x'.repeat(500))
          const llm = yield* LanguageModel
          const res = yield* llm
            .chat(gemini, 'm', [{ role: 'user', content: 'hi' }], false)
            .pipe(Effect.result)
          expect(res._tag).toBe('Failure')
          if (res._tag === 'Failure' && res.failure._tag === 'ApiError') {
            expect(res.failure.status).toBe(429)
            expect(res.failure.body).toHaveLength(300)
          }
        }),
      )
    },
  )

  layer(languageModelLayer(fake))('reports a transport failure as a TransportError', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.reply({ fail: 'connection refused' })
        const llm = yield* LanguageModel
        const res = yield* llm
          .chat(gemini, 'm', [{ role: 'user', content: 'hi' }], false)
          .pipe(Effect.result)
        expect(res._tag).toBe('Failure')
        if (res._tag === 'Failure') expect(res.failure._tag).toBe('TransportError')
      }),
    )
  })

  layer(languageModelLayer(fake))('reports an empty reply as a ChatError', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        fake.json(200, { choices: [{ message: { content: '   ' } }] })
        const llm = yield* LanguageModel
        const res = yield* llm
          .chat(gemini, 'm', [{ role: 'user', content: 'hi' }], false)
          .pipe(Effect.result)
        expect(res._tag).toBe('Failure')
        if (res._tag === 'Failure') expect(res.failure.message).toBe('empty response')
      }),
    )
  })
})

describe('Writer.script and Writer.annotate', () => {
  const fake = makeFakeHttp()
  beforeEach(() => {
    fake.requests.length = 0
    fake.queue.length = 0
  })

  const plan = {
    scenario: { title: 't', setting: 's', premise: 'p', mood: 'calm' },
    characters: [
      { player: 0, name: 'ハル', emoji: '🦊', personality: 'kind', speechStyle: 'polite' },
    ],
    briefings: [],
    linePlan: [
      { index: 0, player: 0, beat: 'b0', grammar: 'g', mood: 'calm' },
      { index: 1, player: 0, beat: 'b1', grammar: 'g', mood: 'calm' },
    ],
  }

  layer(writerLayer(fake))(
    'writes the whole script in one streamed call and fills missing lines with single calls',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          // One streamed script with both lines; the second line is structurally bad, so it is rewritten with `line`.
          const bad = {
            ...lineJSON,
            chunks: [[{ t: '雨' }], [{ t: 'が' }], [{ t: 'です' }]],
          }
          fake.reply({ status: 200, body: sseBody([JSON.stringify({ lines: [lineJSON, bad] })]) })
          fake.chat(JSON.stringify(lineJSON))
          const writer = yield* Writer
          const out = yield* writer.script(gemini, plan, players)
          expect(out).toHaveLength(2)
          expect(out[0]?.english).toBe('It rains today.')
          expect(out[1]?.english).toBe('It rains today.')
          // 1 script call + 1 rewrite for line 1; the judge is off.
          expect(fake.requests).toHaveLength(2)
          const first = JSON.parse(fake.requests[0]?.body ?? '{}')
          expect(first.messages[0].content).toContain(
            'Return only JSON with exactly 2 entries in "lines", in order:',
          )
          // The rewrite is the line prompt, which shows the beat of line 1.
          expect(JSON.parse(fake.requests[1]?.body ?? '{}').messages[0].content).toContain(
            'This beat: b1',
          )
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'rejects a script whose lines are not JSON and writes every line singly',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          // Two script attempts fail (bad JSON, then HTTP error); then each line is written on its own.
          fake.chat('not json')
          fake.status(500, 'down')
          fake.chat(JSON.stringify(lineJSON))
          fake.chat(JSON.stringify(lineJSON))
          const writer = yield* Writer
          const out = yield* writer.script({ ...gemini, model: 'm' }, plan, players)
          expect(out).toHaveLength(2)
          expect(fake.requests).toHaveLength(4)
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'annotates a batch of sentences and rejects one that changes a character',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const good = {
            sentences: [
              {
                words: [
                  { segs: [{ t: '駅', r: 'えき' }], gloss: '', level: 'N5' },
                  { segs: [{ t: 'で' }], gloss: '', level: '' },
                ],
                en: 'At the station.',
                grammar: [],
              },
            ],
          }
          fake.chat(JSON.stringify(good))
          const writer = yield* Writer
          const out = yield* writer.annotate(gemini, ['駅で'], 'N5')
          expect(out).toHaveLength(1)
          expect(out[0]?.words.map((w) => w.segs)).toEqual([
            [{ text: '駅', reading: 'えき' }],
            [{ text: 'で' }],
          ])
          expect(fake.requests).toHaveLength(1)
          expect(JSON.parse(fake.requests[0]?.body ?? '{}').messages[0].content).toContain(
            '0: 駅で',
          )
          const changed = {
            sentences: [
              {
                ...good.sentences[0],
                words: [{ segs: [{ t: '駅', r: 'えき' }], gloss: '', level: 'N5' }],
              },
            ],
          }
          fake.chat(JSON.stringify(changed))
          fake.chat(JSON.stringify(good))
          yield* writer.annotate({ ...gemini, model: 'm2' }, ['駅で'], 'N5')
          const retry = JSON.parse(fake.requests[2]?.body ?? '{}')
          expect(retry.messages[1]?.content ?? '').toContain('Keep every character')
        }),
      )
    },
  )
})

describe('Writer.scriptStream', () => {
  const fake = makeFakeHttp()
  beforeEach(() => {
    fake.requests.length = 0
    fake.queue.length = 0
  })

  const plan = {
    scenario: { title: 't', setting: 's', premise: 'p', mood: 'calm' },
    characters: [
      { player: 0, name: 'ハル', emoji: '🦊', personality: 'kind', speechStyle: 'polite' },
    ],
    briefings: [],
    linePlan: [
      { index: 0, player: 0, beat: 'b0', grammar: 'g', mood: 'calm' },
      { index: 1, player: 0, beat: 'b1', grammar: 'g', mood: 'calm' },
      { index: 2, player: 0, beat: 'b2', grammar: 'g', mood: 'calm' },
    ],
  }
  // Three lines that pass the checks, told apart by their English. Line 1 has a brace and an
  // escaped quote inside a string, which must not end the object early.
  const line0 = { ...lineJSON, english: 'Line zero.' }
  const line1 = { ...lineJSON, english: 'She said "hi" {softly}.' }
  const line2 = { ...lineJSON, english: 'Line two.' }
  const englishOf = (entries: ReadonlyArray<{ readonly line: { readonly english: string } }>) =>
    entries.map((e) => e.line.english)

  layer(writerLayer(fake))(
    'emits each line as soon as it is parsed, before the stream ends',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const body = openStream()
          fake.reply(body.reply)
          const writer = yield* Writer
          const got = yield* Queue.unbounded<ScriptEntry>()
          const fiber = yield* Effect.forkChild(
            writer
              .scriptStream(gemini, plan, players)
              .pipe(Stream.runForEach((e) => Queue.offer(got, e))),
          )
          // The reply's text splits objects across events at arbitrary points.
          const text = JSON.stringify({ lines: [line0, line1, line2] })
          const cut0 = text.indexOf(JSON.stringify(line1)) - 1
          const cut1 = text.indexOf(JSON.stringify(line2)) - 1
          body.push(': OPENROUTER PROCESSING\n\n' + sseEvent(''))
          body.push(sseEvent(text.slice(0, 20)) + sseEvent(text.slice(20, cut0 + 1)))
          const first = yield* Queue.take(got)
          expect(first.index).toBe(0)
          expect(first.line.english).toBe('Line zero.')
          expect(first.line.chunks[1]).toEqual([{ text: '雨', reading: 'あめ' }])
          // Half an event: the scanner waits for the end of the line.
          const event = sseEvent(text.slice(cut0 + 1, cut1 + 1))
          body.push(event.slice(0, 40))
          body.push(event.slice(40))
          const second = yield* Queue.take(got)
          expect(second.index).toBe(1)
          expect(second.line.english).toBe('She said "hi" {softly}.')
          // The body is still open: line 2 has not been sent.
          expect(yield* Queue.size(got)).toBe(0)
          body.push(sseEvent(text.slice(cut1 + 1)) + 'data: [DONE]\n\n')
          body.close()
          yield* Fiber.join(fiber)
          const third = yield* Queue.take(got)
          expect(third.index).toBe(2)
          expect(third.line.english).toBe('Line two.')
          // One streamed request, in JSON mode, with the stream flag; no rewrite was needed.
          expect(fake.requests).toHaveLength(1)
          const req = JSON.parse(fake.requests[0]?.body ?? '{}')
          expect(req.stream).toBe(true)
          expect(req.response_format).toEqual({ type: 'json_object' })
          expect(req.model).toBe('gemini-3.6-flash')
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'rewrites a malformed line singly, with the checked lines before it as history',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          // Line 1 is cut off: it is not JSON, so it is rewritten with the line prompt.
          const text = `{"lines":[${JSON.stringify(line0)},{"chunks":[[{"t":"雨"}],"english":}},${JSON.stringify(line2)}]}`
          fake.reply({ status: 200, body: sseBody([text.slice(0, 50), text.slice(50)]) })
          fake.chat(JSON.stringify({ ...lineJSON, english: 'Rewritten.' }))
          const writer = yield* Writer
          const entries = yield* Stream.runCollect(writer.scriptStream(gemini, plan, players))
          // Lines 0 and 2 arrive from the stream; line 1 arrives when its rewrite is done.
          expect(entries.map((e) => e.index)).toEqual([0, 2, 1])
          expect(englishOf(entries)).toEqual(['Line zero.', 'Line two.', 'Rewritten.'])
          expect(fake.requests).toHaveLength(2)
          const rewrite = JSON.parse(fake.requests[1]?.body ?? '{}')
          // The rewrite is a plain chat call, not streamed.
          expect('stream' in rewrite).toBe(false)
          const prompt: string = rewrite.messages[0].content
          expect(prompt).toContain('This beat: b1')
          // History is the checked lines before line 1 only.
          expect(prompt).toContain('(Line zero.)')
          expect(prompt).not.toContain('Line two.')
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'keeps the lines that arrived when the stream fails, and writes the rest singly',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          const text = `{"lines":[${JSON.stringify(line0)},`
          const body =
            sseEvent(text) + `data: ${JSON.stringify({ error: { message: 'overloaded' } })}\n\n`
          fake.reply({ status: 200, body })
          fake.chat(JSON.stringify(line1))
          fake.chat(JSON.stringify(line2))
          const writer = yield* Writer
          const entries = yield* Stream.runCollect(writer.scriptStream(gemini, plan, players))
          expect(entries[0]?.index).toBe(0)
          expect(entries[0]?.line.english).toBe('Line zero.')
          expect(entries.map((e) => e.index).toSorted((a, b) => a - b)).toEqual([0, 1, 2])
          // A line arrived, so there is no second script attempt: 1 stream + 2 single lines.
          expect(fake.requests).toHaveLength(3)
          expect(JSON.parse(fake.requests[0]?.body ?? '{}').stream).toBe(true)
          expect('stream' in JSON.parse(fake.requests[1]?.body ?? '{}')).toBe(false)
          expect('stream' in JSON.parse(fake.requests[2]?.body ?? '{}')).toBe(false)
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'falls back to single lines when the provider answers without streaming',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          // Both script attempts get a whole chat completion instead of SSE: no `data:` line, so
          // each attempt fails with an empty response and every line is written on its own.
          const script = JSON.stringify({ lines: [line0, line1, line2] })
          fake.chat(script)
          fake.chat(script)
          fake.chat(JSON.stringify(line0))
          fake.chat(JSON.stringify(line0))
          fake.chat(JSON.stringify(line0))
          const writer = yield* Writer
          const entries = yield* Stream.runCollect(
            writer.scriptStream({ gemini: 'g-key', models: 'm1,m2' }, plan, players),
          )
          expect(entries.map((e) => e.index).toSorted((a, b) => a - b)).toEqual([0, 1, 2])
          expect(englishOf(entries)).toEqual(['Line zero.', 'Line zero.', 'Line zero.'])
          expect(fake.requests).toHaveLength(5)
          const bodies = fake.requests.map((r) => JSON.parse(r.body))
          // The two script attempts are streamed and rotate through the model list.
          expect(bodies.slice(0, 2).map((b) => [b.stream, b.model])).toEqual([
            [true, 'm1'],
            [true, 'm2'],
          ])
          expect(bodies.slice(2).every((b) => !('stream' in b))).toBe(true)
        }),
      )
    },
  )

  layer(writerLayer(fake))(
    'asks again without JSON mode when the stream request is rejected with 400',
    (it) => {
      it.effect('runs', () =>
        Effect.gen(function* () {
          fake.status(400, 'response_format is not supported')
          fake.reply({
            status: 200,
            body: sseBody([JSON.stringify({ lines: [line0, line1, line2] })]),
          })
          const writer = yield* Writer
          const entries = yield* Stream.runCollect(
            writer.scriptStream({ ...gemini, model: 'plain' }, plan, players),
          )
          expect(entries.map((e) => e.index)).toEqual([0, 1, 2])
          expect(fake.requests).toHaveLength(2)
          const [first, second] = fake.requests.map((r) => JSON.parse(r.body))
          expect(first.response_format).toEqual({ type: 'json_object' })
          expect(first.stream).toBe(true)
          expect('response_format' in second).toBe(false)
          expect(second.stream).toBe(true)
        }),
      )
    },
  )

  layer(writerLayer(fake))('plays the offline mock lines without a key', (it) => {
    it.effect('runs', () =>
      Effect.gen(function* () {
        const writer = yield* Writer
        const entries = yield* Stream.runCollect(writer.scriptStream({}, plan, players))
        expect(entries.map((e) => e.index)).toEqual([0, 1, 2])
        expect(englishOf(entries)).toEqual([0, 1, 2].map((i) => mockLine(i).english))
        expect(fake.requests).toHaveLength(0)
      }),
    )
  })
})

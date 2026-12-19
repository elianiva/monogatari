import { describe, expect, it } from 'vitest'
import {
  checkLine,
  checkPlan,
  chunkRange,
  identity,
  isPerm,
  levelDesc,
  levelIndex,
  levels,
  lineErr,
  lvIndex,
  lvLabel,
  nLinesFor,
  sentence,
  splitLv,
} from '../src/story/model.ts'
import { chunkText, hasHan, isHan, isKana, parseNotation } from '../src/story/notation.ts'
import {
  BLANK,
  checkChoice,
  checkNotation,
  checkWrite,
  exKind,
  exerciseId,
  fillBlank,
  joinJa,
} from '../src/story/grammar.ts'
import { checkAnnotation } from '../src/story/writer.ts'
import { kana } from '../src/speech/gemini.ts'

describe('parseNotation', () => {
  it('puts furigana on the kanji run only', () => {
    expect(parseNotation('駅[えき]で')).toEqual([{ text: '駅', reading: 'えき' }, { text: 'で' }])
    expect(parseNotation('今日[きょう]は')).toEqual([
      { text: '今日', reading: 'きょう' },
      { text: 'は' },
    ])
    expect(parseNotation('食べました')).toEqual([{ text: '食べました' }])
  })

  it('accepts the full-width brackets', () => {
    expect(parseNotation('学校［がっこう］へ')).toEqual([
      { text: '学校', reading: 'がっこう' },
      { text: 'へ' },
    ])
  })

  it('drops a reading after kana, such as a katakana name', () => {
    expect(parseNotation('ハル[はる]さん')).toEqual([{ text: 'ハルさん' }])
  })

  it('keeps kanji without a reading as text, so the check can reject it', () => {
    expect(parseNotation('雨が')).toEqual([{ text: '雨が' }])
  })

  it('isHan and isKana agree with the Go rules', () => {
    expect(isHan('駅')).toBe(true)
    expect(isHan('々')).toBe(true)
    expect(isHan('あ')).toBe(false)
    expect(isKana('えき')).toBe(true)
    expect(isKana('カタカナー・')).toBe(true)
    expect(isKana('えきA')).toBe(false)
    expect(isKana('')).toBe(false)
    expect(hasHan('abc')).toBe(false)
    expect(chunkText(parseNotation('駅[えき]で'))).toBe('駅で')
  })
})

describe('levels', () => {
  it('splits and labels the 15 steps', () => {
    expect(splitLv(0)).toEqual(['N5', 'lower'])
    expect(splitLv(1)).toEqual(['N5', 'middle'])
    expect(splitLv(4)).toEqual(['N4', 'middle'])
    expect(splitLv(14)).toEqual(['N1', 'upper'])
    expect(splitLv(99)).toEqual(['N1', 'upper'])
    expect(lvLabel(3)).toBe('Low N4')
    expect(levels()).toHaveLength(15)
    expect(levels()[14]).toBe('High N1')
    expect(lvIndex('N4', 'upper')).toBe(5)
    expect(levelIndex('Beginner')).toBe(0)
    expect(levelIndex('Mid N4')).toBe(4)
    expect(levelIndex('N4')).toBe(4)
    expect(levelIndex('nope')).toBe(-1)
    expect(levelDesc.N5).toContain('hiragana')
    expect(chunkRange.N1).toEqual([6, 10])
  })

  it('counts lines in rounds of players', () => {
    expect(nLinesFor(1)).toBe(8)
    expect(nLinesFor(2)).toBe(8)
    expect(nLinesFor(3)).toBe(9)
    expect(nLinesFor(5)).toBe(10)
  })
})

describe('checkPlan', () => {
  const base = {
    scenario: { title: 't', setting: 's', premise: 'p', mood: 'calm' },
    characters: [{ player: 5, name: 'A', emoji: '', personality: 'x', speechStyle: 'y' }],
    briefings: [{ player: 5, reading: 'r', readingEn: 'e', goal: 'g', teach: 't', words: [] }],
    linePlan: [{ index: 9, player: 3, beat: 'b', grammar: 'g', mood: 'nope' }],
  }
  const character = base.characters[0] ?? {
    player: 5,
    name: 'A',
    emoji: '',
    personality: 'x',
    speechStyle: 'y',
  }
  const briefing = base.briefings[0] ?? {
    player: 5,
    reading: 'r',
    readingEn: 'e',
    goal: 'g',
    teach: 't',
    words: [],
  }
  const linePlan = base.linePlan[0] ?? {
    index: 9,
    player: 3,
    beat: 'b',
    grammar: 'g',
    mood: 'nope',
  }

  it('cuts lists to size, numbers players and lines, and defaults emoji and mood', () => {
    const r = checkPlan(base, 1, 1)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.plan.characters[0]?.player).toBe(0)
      expect(r.plan.characters[0]?.emoji).toBe('🙂')
      expect(r.plan.briefings[0]?.player).toBe(0)
      expect(r.plan.linePlan[0]).toMatchObject({ index: 0, player: 0, mood: 'calm' })
    }
  })

  it('reports each missing piece with the Go message', () => {
    const bad = (p: typeof base) => {
      const r = checkPlan(p, 1, 1)
      return r.ok ? '' : r.error
    }
    expect(bad({ ...base, scenario: { ...base.scenario, title: ' ' } })).toBe(
      'scenario.title is empty',
    )
    expect(bad({ ...base, characters: [] })).toBe('need 1 characters, got 0')
    expect(bad({ ...base, briefings: [] })).toBe('need 1 briefings, got 0')
    expect(bad({ ...base, linePlan: [] })).toBe('need 1 line_plan entries, got 0')
    expect(bad({ ...base, characters: [{ ...character, name: '' }] })).toBe(
      'character 0 has no name',
    )
    expect(bad({ ...base, briefings: [{ ...briefing, reading: ' ' }] })).toBe(
      'briefing 0 has no reading',
    )
    expect(bad({ ...base, linePlan: [{ ...linePlan, beat: '' }] })).toBe('line_plan 0 has no beat')
  })
})

describe('checkLine', () => {
  const good = () => ({
    chunks: [
      [{ text: '今日', reading: 'きょう' }, { text: 'は' }],
      [{ text: '雨', reading: 'あめ' }, { text: 'が' }],
      [{ text: '降', reading: 'ふ' }, { text: 'っています' }],
    ],
    acceptedOrders: [
      [0, 1, 2],
      [1, 0, 2],
      [2, 0, 1],
      [0, 1, 2],
      [0, 1],
    ],
    english: 'It is raining today.',
    quiz: { question: 'q', options: ['a', 'b', 'c', 'd'], answer: 1, explanation: 'why' },
  })

  it('keeps the original order and accepted orders that leave the last chunk last', () => {
    const r = checkLine(good())
    expect(r.ok).toBe(true)
    if (r.ok) {
      // [2,0,1] moves the last chunk, [0,1] is not a permutation, and the duplicate [0,1,2] is dropped.
      expect(r.line.acceptedOrders).toEqual([
        [0, 1, 2],
        [1, 0, 2],
      ])
      // No trailing punctuation: 。 is appended to the last chunk.
      expect(chunkText(r.line.chunks[2] ?? [])).toBe('降っています。')
    }
  })

  it('keeps at most 8 accepted orders', () => {
    const d = {
      ...good(),
      chunks: [
        [{ text: 'あ' }],
        [{ text: 'い' }],
        [{ text: 'う' }],
        [{ text: 'え' }],
        [{ text: 'お' }],
        [{ text: 'か' }],
        [{ text: 'き' }],
      ],
    }
    // Eight distinct permutations that keep the last chunk last, then a ninth.
    d.acceptedOrders = [
      [1, 0, 2, 3, 4, 5, 6],
      [0, 2, 1, 3, 4, 5, 6],
      [2, 0, 1, 3, 4, 5, 6],
      [0, 1, 3, 2, 4, 5, 6],
      [1, 0, 3, 2, 4, 5, 6],
      [3, 0, 1, 2, 4, 5, 6],
      [0, 4, 1, 2, 3, 5, 6],
      [4, 0, 1, 2, 3, 5, 6],
      [0, 1, 2, 4, 3, 5, 6],
      [0, 1, 2, 3, 5, 4, 6],
    ]
    const r = checkLine(d)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.line.acceptedOrders).toHaveLength(8)
      expect(r.line.acceptedOrders[7]).toEqual([0, 4, 1, 2, 3, 5, 6])
    }
  })

  it('rejects a kanji segment without furigana and furigana on kana', () => {
    const d = good()
    d.chunks[0] = [{ text: '今日' }, { text: 'は' }]
    expect(checkLine(d)).toMatchObject({
      ok: false,
      error: expect.stringContaining('has kanji but no furigana'),
    })
    const d2 = good()
    d2.chunks[0] = [
      { text: '今日', reading: 'きょう' },
      { text: 'は', reading: 'わ' },
    ]
    // Furigana on kana is dropped, not an error.
    const r2 = checkLine(d2)
    expect(r2.ok).toBe(true)
    if (r2.ok) expect(r2.line.chunks[0]?.[1]).toEqual({ text: 'は' })
    const d3 = good()
    d3.chunks[0] = [{ text: '今日', reading: 'きょうA' }, { text: 'は' }]
    expect(checkLine(d3)).toMatchObject({
      ok: false,
      error: expect.stringContaining('must be hiragana or katakana only'),
    })
  })

  it('rejects two sentences, empty chunks, and bad quizzes', () => {
    const d = good()
    d.chunks[1] = [{ text: '雨', reading: 'あめ' }, { text: '。' }]
    expect(checkLine(d)).toMatchObject({
      ok: false,
      error: 'the line has more than one sentence. Write exactly one sentence',
    })
    const e = good()
    e.chunks[0] = [{ text: ' ' }]
    expect(checkLine(e)).toMatchObject({ ok: false, error: 'chunk 0 is empty' })
    const q = good()
    q.quiz.options = ['a', 'a', 'c', 'd']
    expect(checkLine(q)).toMatchObject({
      ok: false,
      error: 'quiz options must be non-empty and distinct',
    })
    const a = good()
    a.quiz.answer = 4
    expect(checkLine(a)).toMatchObject({ ok: false, error: 'quiz answer must be 0 to 3' })
    const o = good()
    o.quiz.options = ['a', 'b', 'c']
    expect(checkLine(o)).toMatchObject({
      ok: false,
      error: 'quiz needs a question and exactly 4 options',
    })
    const tooFew = good()
    tooFew.chunks = tooFew.chunks.slice(0, 2)
    expect(checkLine(tooFew)).toMatchObject({
      ok: false,
      error: 'chunks must have 3 to 11 entries, got 2',
    })
    const noEnglish = good()
    noEnglish.english = ' '
    expect(checkLine(noEnglish)).toMatchObject({ ok: false, error: 'english is empty' })
  })

  it('rejects a line with punctuation that is not at the end of the sentence', () => {
    const d = good()
    d.chunks[0] = [{ text: '今日', reading: 'きょう' }, { text: '？' }]
    expect(checkLine(d)).toMatchObject({
      ok: false,
      error: 'the line has more than one sentence. Write exactly one sentence',
    })
  })

  it('lineErr checks the chunk count against the level', () => {
    const d = good()
    d.chunks = [
      [{ text: '今日', reading: 'きょう' }, { text: 'は' }],
      [{ text: '雨', reading: 'あめ' }, { text: 'が' }],
      [{ text: '降', reading: 'ふ' }, { text: 'っています' }],
    ]
    // N5 allows 3 to 5 chunks, with one chunk of slack either way; N1 needs 6 to 10.
    expect(lineErr({ ...d, chunks: d.chunks.slice(0, 2) }, 'N5').ok).toBe(false)
    // N5 allows up to 6 chunks (5 plus one of slack); 7 is too many.
    expect(
      lineErr(
        {
          ...d,
          chunks: [
            ...d.chunks,
            [{ text: 'ね' }],
            [{ text: 'よ' }],
            [{ text: 'え' }],
            [{ text: 'お' }],
          ],
        },
        'N5',
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('chunks, but a JLPT N5 line needs 3 to 5'),
    })
    expect(
      lineErr(
        { ...d, chunks: [...d.chunks, [{ text: 'ね' }], [{ text: 'よ' }], [{ text: 'え' }]] },
        'N5',
      ).ok,
    ).toBe(true)
    expect(lineErr(d, 'N5').ok).toBe(true)
    expect(lineErr(d, 'N1')).toMatchObject({
      ok: false,
      error: expect.stringContaining('JLPT N1 line needs 6 to 10'),
    })
  })

  it('sentence and isPerm and identity', () => {
    const d = good()
    expect(sentence(d, identity(3))).toBe('今日は雨が降っています')
    expect(isPerm([0, 1, 2], 3)).toBe(true)
    expect(isPerm([0, 0, 2], 3)).toBe(false)
    expect(isPerm([0, 1], 3)).toBe(false)
  })
})

describe('grammar checks', () => {
  it('joinJa removes spaces between Japanese characters and keeps ASCII spaces', () => {
    expect(joinJa('学校 へ　行きます')).toBe('学校へ行きます')
    expect(joinJa('A: 学校 へ')).toBe('A: 学校へ')
  })

  it('exKind is write every third turn', () => {
    expect([0, 1, 2, 3, 4, 5].map(exKind)).toEqual([
      'choice',
      'choice',
      'write',
      'choice',
      'choice',
      'write',
    ])
  })

  it('checkChoice normalizes the blank, trims options, and gives the id', () => {
    const r = checkChoice({
      sentence: '毎日[まいにち]、学校[がっこう]＿＿＿行[い]きます。',
      options: [' を ', 'へ', 'が', 'と'],
      answer: 1,
      english: 'I go to school.',
      explanation: 'へ marks direction.',
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.exercise._tag).toBe('Choice')
      expect(r.exercise._tag === 'Choice' && r.exercise.sentence).toContain(BLANK)
      expect(r.exercise.id).toBe(
        exerciseId('choice', '毎日[まいにち]、学校[がっこう]＿＿行[い]きます。', ''),
      )
      expect(r.exercise.id).toHaveLength(10)
    }
  })

  it('checkChoice rejects missing or doubled blanks, duplicate options, and kanji without furigana', () => {
    const base = {
      sentence: '学校[がっこう]＿＿行きます。',
      options: ['を', 'へ', 'が', 'と'],
      answer: 0,
      english: 'e',
      explanation: 'x',
    }
    const err = (e: typeof base) => {
      const r = checkChoice(e)
      return r.ok ? '' : r.error
    }
    expect(err({ ...base, sentence: '学校[がっこう]へ行きます。' })).toBe(
      'the sentence needs exactly one blank, written ＿＿',
    )
    expect(err({ ...base, sentence: '学校[がっこう]＿＿＿＿行きます。' })).toContain(
      'has kanji but no furigana',
    )
    expect(err({ ...base, options: ['を', 'を', 'が', 'と'] })).toBe(
      'options must be non-empty and distinct',
    )
    expect(err({ ...base, options: ['を', 'へ', 'が'] })).toBe('exactly 4 options are needed')
    expect(err({ ...base, options: ['を', 'へ', '学校', 'と'] })).toContain(
      'has kanji but no furigana',
    )
    expect(err({ ...base, answer: 9 })).toBe('answer must be 0 to 3')
    expect(err({ ...base, explanation: ' ' })).toBe('english and explanation are required')
  })

  it('checkWrite trims and joins, requires every field, and checks notation', () => {
    const r = checkWrite({
      stem: '週末[しゅうまつ]は',
      task: ' Say what you do. ',
      model: '映画[えいが]を 見[み]ます。',
      english: ' e ',
    })
    expect(r.ok).toBe(true)
    if (r.ok && r.exercise._tag === 'Write') {
      expect(r.exercise.stem).toBe('週末[しゅうまつ]は')
      expect(r.exercise.model).toBe('映画[えいが]を見[み]ます。')
      expect(r.exercise.id).toBe(exerciseId('write', '', '週末[しゅうまつ]は'))
    }
    const bad = checkWrite({ stem: '', task: 't', model: 'm', english: 'e' })
    expect(bad).toMatchObject({ ok: false, error: 'stem, task, model and english are required' })
    const noReading = checkWrite({ stem: '週末は', task: 't', model: '映画を見ます', english: 'e' })
    expect(noReading).toMatchObject({
      ok: false,
      error: expect.stringContaining('has kanji but no furigana'),
    })
  })

  it('checkNotation and fillBlank', () => {
    expect(checkNotation('学校[がっこう]')).toBeNull()
    expect(checkNotation('学校')).toContain('has kanji but no furigana')
    expect(checkNotation('学校[がっこうA]')).toContain('hiragana or katakana only')
    expect(fillBlank(`学校${BLANK}行きます`, 'へ')).toBe('学校へ行きます')
  })
})

describe('checkAnnotation', () => {
  const good = () => ({
    sentences: [
      {
        words: [
          { segs: [{ text: '駅', reading: 'えき' }], gloss: '', level: 'N5' },
          { segs: [{ text: 'で' }], gloss: '', level: '' },
          { segs: [{ text: '待', reading: 'ま' }, { text: 'つ' }], gloss: 'wait', level: 'N4' },
        ],
        en: 'Wait at the station.',
        grammar: [
          { pattern: '〜で', level: 'N5', meaning: 'at', note: 'place', from: 0, to: 1 },
          { pattern: 'bad', level: 'N5', meaning: 'x', note: 'x', from: 2, to: 9 },
        ],
      },
    ],
  })

  it('rejects kanji without a reading', () => {
    const a = good()
    const word = a.sentences[0]?.words[2]
    if (word !== undefined) word.segs = [{ text: '待' }, { text: 'つ' }]
    const r = checkAnnotation(a.sentences, ['駅で待つ'])
    expect(r.error).toContain('has kanji without a reading')
  })

  it('keeps the grammar ranges that fit, drops the rest, and rejects a changed sentence', () => {
    const a = good()
    const r = checkAnnotation(a.sentences, ['駅で待つ'])
    expect(r.error).toBeNull()
    expect(r.sentences[0]?.grammar).toHaveLength(1)
    expect(r.sentences[0]?.grammar[0]?.pattern).toBe('〜で')
    expect(checkAnnotation(good().sentences, ['駅で待った']).error).toContain(
      'Keep every character',
    )
    expect(checkAnnotation(good().sentences, ['駅で待つ', 'もう一つ']).error).toBe(
      '1 sentences, but the text has 2. Return one entry per numbered sentence',
    )
  })

  it('rejects an unknown level and empty words', () => {
    const a = good()
    const first = a.sentences[0]?.words[0]
    if (first !== undefined) first.level = 'N9'
    expect(checkAnnotation(a.sentences, ['駅で待つ']).error).toContain('level "N9" is not N5 to N1')
    const b = good()
    const empty = b.sentences[0]
    if (empty !== undefined) empty.words = []
    expect(checkAnnotation(b.sentences, ['駅で待つ']).error).toBe('sentence 0 has no words')
  })
})

describe('kana', () => {
  it('reads the furigana of each kanji and the kana around it', () => {
    expect(
      kana({
        chunks: [
          [{ text: '今日', reading: 'きょう' }, { text: 'は' }],
          [{ text: '雨', reading: 'あめ' }, { text: 'が' }],
        ],
      }),
    ).toBe('きょうはあめが')
  })
})

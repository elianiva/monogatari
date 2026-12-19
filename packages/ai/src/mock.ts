import type {
  Briefing,
  Character,
  Exercise,
  LineData,
  LinePlan,
  Plan,
  ReadingSentence,
} from '@monogatari/rpc/content'
import { chunkText, hasHan, parseNotation } from './notation.ts'

/**
 * Offline content, used when no key is set so the app can be tried without a
 * key. Ported from internal/game/mock.go and the mock parts of reading.go on
 * main.
 */

type MockSrc = {
  readonly chunks: string
  readonly orders: ReadonlyArray<ReadonlyArray<number>> | null
  readonly en: string
  readonly q: string
  readonly opts: ReadonlyArray<string>
  readonly ans: number
  readonly why: string
  readonly beat: string
  readonly grammar: string
  readonly mood: string
}

const mockBank: ReadonlyArray<MockSrc> = [
  {
    chunks: '今日[きょう]は|雨[あめ]が|たくさん|降[ふ]っています',
    orders: [[0, 2, 1, 3]],
    en: 'It is raining a lot today.',
    q: '「雨が降っています」の「が」はなに？ (What does が mark?)',
    opts: ['The subject', 'The place', 'The time', 'The tool'],
    ans: 0,
    why: 'が marks the subject that does the action: rain.',
    beat: 'A rainy day begins.',
    grammar: 'Subject particle が',
    mood: 'calm',
  },
  {
    chunks: 'わたしは|友達[ともだち]と|カフェで|待[ま]っています',
    orders: [[0, 2, 1, 3]],
    en: 'I am waiting with a friend at a café.',
    q: '「友達と」の「と」は？ (What does と mean here?)',
    opts: ['from', 'with', 'to (a place)', 'only'],
    ans: 1,
    why: "と means 'together with' a person.",
    beat: 'Two friends wait in a café.',
    grammar: 'Particle と (with)',
    mood: 'happy',
  },
  {
    chunks: '田中[たなか]さんが|遅[おく]れて|来[き]ました',
    orders: null,
    en: 'Mr. Tanaka came late.',
    q: '「遅れて」の意味は？ (What does 遅れて mean?)',
    opts: ['being early', 'being late', 'being angry', 'being quiet'],
    ans: 1,
    why: '遅れる means to be late.',
    beat: 'A third friend arrives late.',
    grammar: 'て-form linking verbs',
    mood: 'tense',
  },
  {
    chunks: '彼[かれ]は|傘[かさ]を|忘[わす]れたので|濡[ぬ]れました',
    orders: null,
    en: 'He forgot his umbrella, so he got wet.',
    q: '「ので」の意味は？ (What does ので express?)',
    opts: ['a reason', 'a wish', 'a contrast', 'a question'],
    ans: 0,
    why: 'ので gives the reason for what follows.',
    beat: 'He is soaked.',
    grammar: 'Reason ので',
    mood: 'sad',
  },
  {
    chunks: 'わたしは|タオルを|貸[か]して|あげました',
    orders: [[0, 1, 2, 3]],
    en: 'I lent him a towel.',
    q: '「貸してあげました」の「あげる」は？ (What does あげる add?)',
    opts: ['Doing a favor for someone', 'A past dream', 'A strong order', 'A guess'],
    ans: 0,
    why: '〜てあげる means doing something for someone.',
    beat: 'A small kindness.',
    grammar: '〜てあげる',
    mood: 'happy',
  },
  {
    chunks: '三人[さんにん]で|温[あたた]かい|コーヒーを|飲[のみ]ました',
    orders: [[0, 2, 1, 3]],
    en: 'The three of us drank hot coffee.',
    q: '「三人で」の「で」は？ (What does で mean here?)',
    opts: ['Place of birth', 'As a group of', 'Direction', 'Cause of sadness'],
    ans: 1,
    why: "で after a number of people means 'as a group of'.",
    beat: 'They warm up together.',
    grammar: 'Particle で (by/as a group)',
    mood: 'calm',
  },
  {
    chunks: '雨[あめ]が|止[や]んだら|公園[こうえん]へ|行[い]きましょう',
    orders: [[2, 0, 1, 3]],
    en: "Once the rain stops, let's go to the park.",
    q: '「止んだら」の「たら」は？ (What does たら express?)',
    opts: ['If / once', 'Because', 'Although', 'Never'],
    ans: 0,
    why: "〜たら means 'if' or 'once' something happens.",
    beat: 'The sky clears.',
    grammar: 'Conditional たら',
    mood: 'excited',
  },
  {
    chunks: '外[そと]に|出[で]ると|空[そら]に|虹[にじ]が|ありました',
    orders: [[2, 0, 1, 3, 4]],
    en: 'When we went outside, there was a rainbow in the sky.',
    q: '「虹」はなに？ (What is 虹?)',
    opts: ['rainbow', 'cloud', 'star', 'wind'],
    ans: 0,
    why: '虹 means rainbow.',
    beat: 'A rainbow appears.',
    grammar: 'Discovery with と',
    mood: 'mysterious',
  },
  {
    chunks: 'みんなで|写真[しゃしん]を|撮[と]りました',
    orders: [[1, 0, 2]],
    en: 'Everyone took a photo together.',
    q: '「撮りました」の意味は？ (What does 撮りました mean?)',
    opts: ['took (a photo)', 'wrote', 'bought', 'lost'],
    ans: 0,
    why: '撮る is the verb for taking photos.',
    beat: 'A photo to remember.',
    grammar: 'Verb 撮る',
    mood: 'happy',
  },
  {
    chunks: '今日[きょう]は|楽[たの]しい|一日[いちにち]でした',
    orders: null,
    en: 'Today was a fun day.',
    q: '「楽しい」の反対は？ (What is the opposite of 楽しい?)',
    opts: ['つまらない', 'おいしい', 'あたたかい', 'ちかい'],
    ans: 0,
    why: 'つまらない means boring, the opposite of fun.',
    beat: 'A warm ending.',
    grammar: 'い-adjective + でした',
    mood: 'calm',
  },
]

/** A player as the mock plan needs them: the player index and their JLPT level. */
export type MockPlayer = { readonly index: number; readonly level: string }

const EMOJIS = ['🦊', '🐼', '🐰', '🐱', '🐸', '🐻']
const NAMES = ['ハル', 'ミオ', 'ソラ', 'リン', 'ユキ', 'アオ']

const READS: Readonly<Record<string, string>> = {
  N5: '今日[きょう]は雨[あめ]です。\nわたしは友達[ともだち]とカフェにいます。\nコーヒーを飲[の]みます。',
  N4: '今日[きょう]は雨[あめ]がたくさん降[ふ]っています。\n友達[ともだち]と会[あ]うので、カフェで待[ま]っています。',
  N3: '雨[あめ]が降[ふ]っているので、カフェで友達[ともだち]を待[ま]っていた。\nそこへ、傘[かさ]を忘[わす]れた友達[ともだち]が来[き]た。',
  N2: '突然[とつぜん]の雨[あめ]に降[ふ]られ、一同[いちどう]はカフェに駆[か]け込[こ]んだ。',
  N1: 'にわか雨[あめ]に足止[あしど]めを食[く]らった面々[めんめん]は、カフェで雨宿[あまやど]りをすることにした。',
}

const GOALS: Readonly<Record<string, string>> = {
  N5: 'Practise は, が, と and basic ます-form verbs.',
  N4: 'Practise ので (reason) and て-form linking.',
  N3: 'Practise たら and ので in natural sentences.',
  N2: 'Notice formal phrasing and passive forms.',
  N1: 'Notice nuance and literary vocabulary.',
}

/** The offline story plan: a café on a rainy day, one line per player. */
export const mockPlan = (ps: ReadonlyArray<MockPlayer>, nLines: number): Plan => {
  const characters: Array<Character> = []
  const briefings: Array<Briefing> = []
  for (const pl of ps) {
    characters.push({
      player: pl.index,
      name: NAMES[pl.index % 6] ?? 'ハル',
      emoji: EMOJIS[pl.index % 6] ?? '🦊',
      personality: 'friendly',
      speechStyle: 'casual polite',
    })
    briefings.push({
      player: pl.index,
      reading: READS[pl.level] ?? READS.N5 ?? '',
      readingEn: 'It is raining. Friends wait for each other in a café and share coffee.',
      goal: GOALS[pl.level] ?? GOALS.N5 ?? '',
      teach: 'Explain one particle from your lines to the group.',
      words: [
        { jp: '雨', reading: 'あめ', en: 'rain' },
        { jp: '友達', reading: 'ともだち', en: 'friend' },
        { jp: '傘', reading: 'かさ', en: 'umbrella' },
      ],
    })
  }
  const linePlan: Array<LinePlan> = []
  for (let i = 0; i < nLines; i++) {
    const m = mockBank[i % mockBank.length]
    if (m === undefined) continue
    linePlan.push({
      index: i,
      player: ps.length === 0 ? 0 : i % ps.length,
      beat: m.beat,
      grammar: m.grammar,
      mood: m.mood,
    })
  }
  return {
    scenario: {
      title: '雨の日のカフェ',
      setting: 'A small café on a rainy afternoon in Kyoto.',
      premise:
        'Friends meet at a café while it pours outside. A late arrival and a forgotten umbrella lead to a small adventure.',
      mood: 'calm',
    },
    characters,
    briefings,
    linePlan,
  }
}

/** One offline story line. The caller should still run it through `checkLine`; the mock data is valid. */
export const mockLine = (i: number): LineData => {
  const m = mockBank[i % mockBank.length] ?? mockBank[0]
  if (m === undefined) {
    return {
      chunks: [],
      acceptedOrders: [],
      english: '',
      quiz: { question: '', options: [], answer: 0, explanation: '' },
    }
  }
  return {
    chunks: m.chunks.split('|').map((c) => parseNotation(c)),
    acceptedOrders: (m.orders ?? []).map((o) => [...o]),
    english: m.en,
    quiz: { question: m.q, options: [...m.opts], answer: m.ans, explanation: m.why },
  }
}

const mockChoice = [
  {
    sentence: '毎日[まいにち]、学校[がっこう]＿＿行[い]きます。',
    options: ['を', 'へ', 'が', 'と'],
    answer: 1,
    english: 'I go to school every day.',
    explanation: 'へ marks the direction of movement.',
  },
  {
    sentence: 'わたし＿＿コーヒーが好[す]きです。',
    options: ['は', 'を', 'に', 'で'],
    answer: 0,
    english: 'I like coffee.',
    explanation: 'は marks the topic of the sentence.',
  },
  {
    sentence: '雨[あめ]が降[ふ]っている＿＿、出[で]かけません。',
    options: ['のに', 'ので', 'けど', 'ても'],
    answer: 1,
    english: 'It is raining, so I will not go out.',
    explanation: 'ので gives a reason for what follows.',
  },
  {
    sentence: '友達[ともだち]＿＿会[あ]いました。',
    options: ['を', 'が', 'に', 'は'],
    answer: 2,
    english: 'I met a friend.',
    explanation: '会う takes the particle に for the person you meet.',
  },
] as const

const mockWrite = [
  {
    stem: '週末[しゅうまつ]は',
    task: 'Say what you do on the weekend.',
    model: '週末[しゅうまつ]は友達[ともだち]と映画[えいが]を見[み]ます。',
    english: 'On weekends I watch a movie with a friend.',
  },
  {
    stem: 'わたしは毎朝[まいあさ]',
    task: 'Say what you do every morning.',
    model: 'わたしは毎朝[まいあさ]コーヒーを飲[の]みます。',
    english: 'Every morning I drink coffee.',
  },
] as const

/** Offline grammar exercises, used without a key. They are generic: they do not follow the chosen point. */
export const mockExercises = (kind: 'choice' | 'write', n: number): Array<Exercise> => {
  const out: Array<Exercise> = []
  for (let i = 0; i < n; i++) {
    const id = `mock-${kind}-${i}`
    if (kind === 'write') {
      const w = mockWrite[i % mockWrite.length] ?? mockWrite[0]
      if (w === undefined) continue
      out.push({
        _tag: 'Write',
        id,
        stem: w.stem,
        task: w.task,
        model: w.model,
        english: w.english,
        level: '',
      })
    } else {
      const c = mockChoice[i % mockChoice.length] ?? mockChoice[0]
      if (c === undefined) continue
      out.push({
        _tag: 'Choice',
        id,
        sentence: c.sentence,
        options: [...c.options],
        answer: c.answer,
        english: c.english,
        explanation: c.explanation,
        level: '',
      })
    }
  }
  return out
}

/** Splits each sentence into runs of one script, for offline play. */
export const mockAnnotation = (raw: ReadonlyArray<string>): Array<ReadingSentence> => {
  const kind = (c: string): number => {
    if (hasHan(c)) return 0
    if (/\p{Script=Hiragana}/u.test(c)) return 1
    if (/[\p{P}\p{S}]/u.test(c)) return 3
    return 2
  }
  const out: Array<ReadingSentence> = []
  for (const s of raw) {
    const sent: {
      words: ReadingSentence['words'][number][]
      en: string
      grammar: ReadingSentence['grammar'][number][]
    } = {
      words: [],
      en: '(offline: no translation)',
      grammar: [],
    }
    const rs = Array.from(s)
    let i = 0
    while (i < rs.length) {
      let j = i + 1
      while (j < rs.length && kind(rs[j] ?? '') === kind(rs[i] ?? '')) j++
      const t = rs.slice(i, j).join('')
      if (kind(rs[i] ?? '') === 0) {
        sent.words.push({
          segs: [{ text: t, reading: 'か'.repeat(j - i) }],
          gloss: '(offline)',
          level: 'N4',
        })
      } else {
        sent.words.push({ segs: [{ text: t }], gloss: '', level: '' })
      }
      i = j
    }
    if (sent.words.length > 1) {
      sent.grammar.push({
        pattern: '〜です',
        level: 'N5',
        meaning: 'polite ending',
        note: 'Offline sample.',
        from: 0,
        to: 1,
      })
    }
    out.push(sent)
  }
  return out
}

/** The kana reading of a line: the furigana of each kanji and the kana around it. */
export const kana = (d: Pick<LineData, 'chunks'>): string =>
  d.chunks
    .map((c) =>
      c.map((s) => (s.reading !== undefined && s.reading !== '' ? s.reading : s.text)).join(''),
    )
    .join('')

export { chunkText }

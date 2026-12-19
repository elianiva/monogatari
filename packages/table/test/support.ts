import { Schema } from 'effect'
import { Plan, LineData, ChoiceExercise, WriteExercise } from '@monogatari/rpc/content'
import type { Exercise, LineData as Line, Plan as PlanT } from '@monogatari/rpc/content'
import type { Job, TableIntent } from '@monogatari/rpc/table'
import type { Viewer } from '@monogatari/rpc/viewer'
import type { JobTag } from '@monogatari/rpc/table'
import type { TableState } from '../src/state.ts'
import { stepTable, initialTableState } from '../src/table.ts'

export type Table = ReturnType<typeof newTable>

export const viewerOf = (
  id: number | null,
  name: string,
  level = 'Low N5',
  admin = false,
): Viewer => ({
  userId: id,
  admin,
  name,
  level,
})

/** A table and helpers that drive it like the host does. */
export const newTable = (start = 1_000_000) => {
  let state: TableState = initialTableState()
  let now = start
  const started: Array<Job> = []
  const notices: Array<{ to: string; message: string }> = []

  const apply = (event: Parameters<typeof stepTable>[1], at = now, seed = 'seed') => {
    now = at
    const out = stepTable(state, event, { now, seed })
    state = out.state
    for (const { job } of out.jobs) started.push(job)
    notices.push(...out.notices)
    return out
  }

  const t = {
    get state() {
      return state
    },
    get now() {
      return now
    },
    get jobs() {
      return started
    },
    get notices() {
      return notices
    },
    setNow(at: number) {
      now = at
    },
    connect: (viewer: Viewer, at = now) => apply({ _tag: 'Connect', viewer }, at),
    disconnect: (viewer: Viewer, at = now) => apply({ _tag: 'Disconnect', viewer }, at),
    act: (viewer: Viewer, intent: TableIntent, at = now) =>
      apply({ _tag: 'Intent', viewer, intent }, at),
    done: (id: string, tag: JobTag, result: unknown, at = now) =>
      apply({ _tag: 'JobDone', id, tag, result }, at),
    fail: (id: string, message: string, at = now) =>
      apply({ _tag: 'JobFailed', id, reason: 'model', message }, at),
    wake: (at = now) => apply({ _tag: 'Wake' }, at),
    /** The newest job of a tag that has not been answered yet. */
    pending: (tag: string) => state.pending.filter((p) => p.tag === tag),
    lastJob: (tag: string): Job | undefined => {
      for (let i = started.length - 1; i >= 0; i--) {
        const job = started[i]
        if (job !== undefined && job._tag === tag) return job
      }
      return undefined
    },
  }
  return t
}

export const open = (t: Table, ...viewers: Array<Viewer>) => {
  for (const v of viewers) t.connect(v)
  return t
}

/** Starts a two-player story game to the briefing, with a plan answered but no lines yet. */
export const storyToBriefing = (t: Table, a: Viewer, b: Viewer) => {
  t.connect(a)
  t.connect(b)
  t.act(a, { _tag: 'story.join' })
  t.act(b, { _tag: 'story.join' })
  t.act(a, { _tag: 'story.ready' })
  t.act(b, { _tag: 'story.ready' })
  const planJob = t.pending('story.plan')[0]
  if (planJob === undefined) throw new Error('no plan job started')
  t.done(
    planJob.id,
    'story.plan',
    makePlan(
      t.state.story.players.map((p, i) => ({ index: i, name: p.name, level: p.level, pos: p.pos })),
    ),
  )
  return planJob.id
}

export const makePlan = (
  players: ReadonlyArray<{
    index: number
    name: string
    level: 'N5' | 'N4' | 'N3' | 'N2' | 'N1'
    pos: 'lower' | 'middle' | 'upper'
  }>,
): PlanT => {
  const n = Math.max(1, players.length)
  const lines = Math.ceil(8 / n) * n
  return Schema.decodeSync(Plan)({
    scenario: {
      title: '雨の日のカフェ',
      setting: 'A café.',
      premise: 'Friends meet.',
      mood: 'calm',
    },
    characters: players.map((p) => ({
      player: p.index,
      name: `ハル${p.index}`,
      emoji: '🦊',
      personality: 'friendly',
      speechStyle: 'casual',
    })),
    briefings: players.map((p) => ({
      player: p.index,
      reading: '今日[きょう]は雨[あめ]です。',
      readingEn: 'It rains today.',
      goal: 'Practise particles.',
      teach: 'Teach は.',
      words: [{ jp: '雨', reading: 'あめ', en: 'rain' }],
    })),
    linePlan: Array.from({ length: lines }, (_, i) => ({
      index: i,
      player: i % n,
      beat: `Beat ${i}`,
      grammar: '〜は',
      mood: 'calm',
    })),
  })
}

/** A line whose accepted orders are the identity and {1,0,2,3}. */
export const makeLine = (): Line =>
  Schema.decodeSync(LineData)({
    chunks: [
      [{ text: '私', reading: 'わたし' }, { text: 'は' }],
      [{ text: '駅', reading: 'えき' }, { text: 'で' }],
      [{ text: '友達', reading: 'ともだち' }, { text: 'に' }],
      [{ text: '会', reading: 'あ' }, { text: 'いました' }],
    ],
    acceptedOrders: [
      [0, 1, 2, 3],
      [1, 0, 2, 3],
    ],
    english: 'I met a friend at the station.',
    quiz: {
      question: 'Where did I meet a friend?',
      options: ['駅', '家', '学校', '店'],
      answer: 0,
      explanation: '駅 means station.',
    },
  })

export const makeChoice = (id = 'q1', answer = 1): Exercise =>
  Schema.decodeSync(ChoiceExercise)({
    _tag: 'Choice',
    id,
    sentence: '毎日[まいにち]、学校[がっこう]＿＿行[い]きます。',
    options: ['を', 'へ', 'が', 'と'],
    answer,
    english: 'I go to school every day.',
    explanation: 'へ marks direction.',
    level: 'N5',
  })

export const makeWrite = (id = 'w1'): Exercise =>
  Schema.decodeSync(WriteExercise)({
    _tag: 'Write',
    id,
    stem: '週末[しゅうまつ]は',
    task: 'Say what you do on the weekend.',
    model: '週末[しゅうまつ]は友達[ともだち]と映画[えいが]を見[み]ます。',
    english: 'On weekends I watch a movie with a friend.',
    level: 'N5',
  })

/** Returns a value that must exist in a test, failing the test otherwise. */
export const must = <T>(value: T | undefined | null, what = 'value'): T => {
  if (value === undefined || value === null) throw new Error(`expected ${what}`)
  return value
}

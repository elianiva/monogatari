import { Schema } from 'effect'
import {
  Character,
  Exercise,
  LineData,
  Plan,
  Pron,
  ReadingSentence,
  Verdict,
} from '@monogatari/rpc/content'
import type { Briefing } from '@monogatari/rpc/content'
import { Job, JobDone, PlayerInfo, TableEvent, identityOf } from '@monogatari/rpc/table'
import type { TableIntent as Intent } from '@monogatari/rpc/table'
import type { Viewer } from '@monogatari/rpc/viewer'
import {
  AUTO_NEXT_MS,
  GRACE_MS,
  LEFT_GRACE_MS,
  LOBBY_DROP_MS,
  MAX_ANSWER_CHARS,
  MAX_CLIP_BYTES,
  MAX_GAMES_PER_HOUR,
  MAX_NAME_CHARS,
  MAX_PLAYERS,
  MAX_READ_CHARS,
  MAX_READ_SENTENCES,
  READ_BATCH,
} from '@monogatari/rpc/table'
import { grammarById } from './grammar.ts'
import { exerciseKind } from './grammar.ts'
import {
  JLPT,
  acceptedOrder,
  checkLine,
  checkLineLevel,
  checkPlan,
  identity,
  levelIndex,
  linesFor,
  parseNotation,
  splitLevel,
} from './model.ts'
import {
  AnnotationResult,
  checkAnnotation,
  splitSentences,
  wordPos,
  wordReading,
  wordSent,
  wordText,
} from './reading.ts'
import { DEFAULT_READ_PREFS, TableState, canModerate, initialTableState } from './state.ts'
import type {
  Deadline,
  MutableDeadline,
  MutablePending,
  MutablePlayer,
  MutableRead,
  MutableReadPrefs,
  MutableReader,
  MutableState,
  MutableStory,
  MutableStoryTurn,
  MutableViewer,
  ReadCheck,
  ReadPrefs,
  Step,
} from './state.ts'

export type { TableState } from './state.ts'
export { initialTableState }

export const TableInput = Schema.Struct({
  /** Milliseconds since the epoch. Never read from a global clock. */
  now: Schema.Finite,
  /** Seeds every shuffle and public id, so the same inputs give the same next state. */
  seed: Schema.String,
})
export type TableInput = typeof TableInput.Type

export const TableOutput = Schema.Struct({
  state: TableState,
  /** Work to run. Report each result with `JobDone` or `JobFailed` and this `id`. */
  jobs: Schema.Array(Schema.Struct({ id: Schema.String, job: Job })),
  /** When the host must call again with a `Wake` event, or null when nothing is due. */
  wakeAt: Schema.NullOr(Schema.Finite),
  /** Messages for one viewer, such as a refused join. */
  notices: Schema.Array(Schema.Struct({ to: Schema.String, message: Schema.String })),
})
export type TableOutput = typeof TableOutput.Type

export interface Notice {
  readonly to: string
  readonly message: string
}

/**
 * Applies one event to the table. It is a pure function of the state, the
 * event, the time, and the seed: it returns the next state, the jobs the host
 * must start, the time the host must wake the table again, and any notice for
 * one viewer.
 */
export const stepTable = (state: TableState, event: TableEvent, input: TableInput): TableOutput => {
  const c = new Ctx(clone(state), input.now, input.seed)
  switch (event._tag) {
    case 'Connect':
      connect(c, event.viewer)
      break
    case 'Disconnect':
      disconnect(c, event.viewer)
      break
    case 'Intent':
      act(c, event.viewer, event.intent)
      break
    case 'JobDone':
      jobDone(c, event.id, event.tag, event.result)
      break
    case 'JobFailed':
      jobFailed(c, event.id, event.reason, event.message)
      break
    case 'Wake':
      break
  }
  settle(c)
  // The draft became the next state; strip the undefined optionals it may carry.
  const next = Schema.decodeUnknownSync(TableState)(strip(c.state))
  return {
    state: next,
    jobs: c.jobs,
    wakeAt: nextWake(next),
    notices: c.notices,
  }
}

/** Drops keys whose value is undefined, the way an encoded JSON value would. */
const strip = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(strip)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = strip(v)
    }
    return out
  }
  return value
}

// ── The working context ──────────────────────────────────────────────────────

const clone = (state: TableState): MutableState => ({
  ...state,
  viewers: state.viewers.map((v) => ({ ...v, open: { ...v.open } })),
  story: {
    ...state.story,
    players: state.story.players.map((p) => ({ ...p })),
    turns: state.story.turns.map((t) => ({ ...t })),
    log: state.story.log.map((l) => ({ ...l })),
    bank: [...state.story.bank],
    placed: [...state.story.placed],
    wrong: [...state.story.wrong],
    reports: [...state.story.reports],
    starts: [...state.story.starts],
  },
  read: {
    ...state.read,
    readers: state.read.readers.map((r) => ({ ...r })),
    sentences: state.read.sentences.map((s) => ({ ...s })),
    stuck: state.read.stuck.map((s) => ({ ...s })),
    looks: state.read.looks.map((l) => ({ ...l, tokens: [...l.tokens] })),
    prefs: state.read.prefs.map((p) => ({ ...p, prefs: { ...p.prefs } })),
  },
  pending: state.pending.map((p) => ({ ...p })),
  deadlines: state.deadlines.map((d) => ({ ...d })),
  finished: [...state.finished],
})

const rngFor = (seed: string): (() => number) => {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  let x = h === 0 ? 0x9e3779b9 : h
  return () => {
    x ^= x << 13
    x >>>= 0
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    return x / 0x100000000
  }
}

class Ctx {
  readonly state: MutableState
  readonly now: number
  readonly jobs: Array<{ id: string; job: Job }> = []
  readonly notices: Array<Notice> = []
  private rand: () => number
  private readonly seed: string

  constructor(state: MutableState, now: number, seed: string) {
    this.state = state
    this.now = now
    this.seed = seed
    this.rand = rngFor(`${seed}#${state.nonce}`)
  }

  /** A number in [0, 1), drawing a fresh stream after every value so two draws never repeat. */
  next(): number {
    const value = this.rand()
    this.state.nonce += 1
    if (this.state.nonce > 1_000_000_000) this.state.nonce = 0
    this.rand = rngFor(`${this.seed}#${this.state.nonce}`)
    return value
  }

  /** A public seat handle: six hex digits. */
  publicId(): string {
    const hex = '0123456789abcdef'
    let out = ''
    for (let i = 0; i < 6; i++) out += hex[Math.floor(this.next() * 16)] ?? '0'
    return out
  }

  /** The viewer state for a token, created on first sight with the Go room's defaults. */
  viewer(viewer: Viewer): MutableViewer {
    const id = identityOf(viewer)
    const found = this.state.viewers.find((v) => v.token === id.token)
    if (found !== undefined) return found
    const made: MutableViewer = {
      token: id.token,
      name: id.name,
      admin: id.admin,
      userId: id.userId,
      profileLevel: id.level,
      sockets: 0,
      hideFuri: false,
      open: { log: false, en: false, tr: false, pick: false },
      joinError: '',
    }
    this.state.viewers.push(made)
    return made
  }

  find(token: string): MutableViewer | undefined {
    return this.state.viewers.find((v) => v.token === token)
  }

  online(token: string): boolean {
    return (this.find(token)?.sockets ?? 0) > 0
  }

  toast(to: string, message: string): void {
    this.notices.push({ to, message })
  }

  /** Starts a job and records that the table waits for it. */
  start(
    tag: Job['_tag'],
    job: Job,
    gen: number,
    extra: { turn?: number; pool?: string; from?: number; count?: number } = {},
  ): string {
    const id = `j${this.state.nextJob}`
    this.state.nextJob += 1
    const pending: MutablePending = { id, tag, gen, turn: extra.turn ?? -1 }
    if (extra.pool !== undefined) pending.pool = extra.pool
    if (extra.from !== undefined) pending.from = extra.from
    if (extra.count !== undefined) pending.count = extra.count
    this.state.pending.push(pending)
    this.jobs.push({ id, job })
    return id
  }

  /** Drops a pending job: the host can still report it, and the result is ignored. */
  cancel(id: string): void {
    this.state.pending = this.state.pending.filter((p) => p.id !== id)
    this.finish(id)
  }

  finish(id: string): void {
    if (!this.state.finished.includes(id)) this.state.finished.push(id)
    if (this.state.finished.length > 256) this.state.finished = this.state.finished.slice(-256)
  }

  /** Cancels every pending job of a generation for the story or the reading. */
  cancelPending(tags: ReadonlyArray<string>, gen: number): void {
    for (const p of this.state.pending.slice()) {
      if (p.tag.startsWith('story.') || tags.includes(p.tag)) {
        if (p.gen === gen) this.cancel(p.id)
      }
    }
  }
}

// ── Story helpers ────────────────────────────────────────────────────────────

const on = (c: Ctx, p: MutablePlayer): boolean => !p.left && c.online(p.token)
type PlayerState = MutablePlayer

const readCheckOf = (st: MutableStory): ReadCheck => (st.mode !== 'story' ? 'off' : st.readCheck)

const readingStep = (step: Step): boolean =>
  step === 'reading' || step === 'hearing' || step === 'heard'

const clearReady = (st: MutableStory): void => {
  for (const p of st.players) p.ready = false
}

const prefLevel = (c: Ctx, token: string): number => c.find(token)?.pref ?? 1

const readyCount = (c: Ctx): { ready: number; connected: number } => {
  let readyN = 0
  let connected = 0
  for (const p of c.state.story.players) {
    if (on(c, p)) {
      connected++
      if (p.ready) readyN++
    }
  }
  return { ready: readyN, connected }
}

const activePlayer = (c: Ctx): PlayerState | undefined => {
  const st = c.state.story
  if (st.phase !== 'playing' || st.turn >= st.turns.length) return undefined
  const pi = st.turns[st.turn]?.plan.player ?? -1
  return st.players[pi]
}

const activeTurn = (c: Ctx): MutableStoryTurn | undefined => {
  const st = c.state.story
  if (st.phase !== 'playing') return undefined
  return st.turns[st.turn]
}

/** Puts the game back in the lobby with a message, keeping the players who are still online. */
const toLobby = (c: Ctx, message: string): void => {
  const st = c.state.story
  c.cancelPending([], st.genId)
  st.genId += 1
  st.phase = 'lobby'
  st.error = message
  st.plan = undefined
  st.turns = []
  st.log = []
  st.solo = false
  st.text = ''
  st.verdict = undefined
  st.pron = undefined
  st.reports = []
  st.step = 'scene'
  st.turn = 0
  st.auto = false
  st.bank = []
  st.placed = []
  st.wrong = []
  st.pick = -1
  st.players = st.players.filter((p) => on(c, p))
  for (const p of st.players) {
    p.ready = false
    p.step = 0
  }
  clearDeadline(c, 'auto')
  clearDeadline(c, 'auto-next')
  clearDeadline(c, 'abandon')
}

/** Opens turn `from`, skipping failed turns, or ends the game when none is left. */
const enterTurn = (c: Ctx, from: number): void => {
  const st = c.state.story
  let i = from
  while (i < st.turns.length && st.turns[i]?.status === 'failed') {
    st.log.push({
      turn: i,
      player: st.turns[i]?.plan.player ?? 0,
      correct: false,
      auto: false,
      skipped: true,
    })
    i++
  }
  st.turn = i
  st.auto = false
  st.bank = []
  st.placed = []
  st.wrong = []
  st.pick = -1
  st.text = ''
  st.verdict = undefined
  st.pron = undefined
  clearDeadline(c, 'auto-next')
  if (i >= st.turns.length) {
    st.phase = 'finished'
    st.step = 'scene'
    clearDeadline(c, 'auto')
    return
  }
  st.step = 'scene'
  const t = st.turns[i]
  if (t !== undefined && t.exercise !== undefined && t.status === 'ready') {
    st.step = t.exercise._tag === 'Choice' ? 'quiz' : 'write'
  }
  armAuto(c)
}

/** Plays the turn with the right answers. It is logged as auto and earns no star. */
const autoFill = (c: Ctx, turn: number): void => {
  const st = c.state.story
  const t = st.turns[turn]
  if (t === undefined) return
  // The quiz is already answered: only the reading is left, so the turn ends.
  if (readCheckOf(st) === 'after' && readingStep(st.step)) {
    enterTurn(c, turn + 1)
    return
  }
  if (t.exercise !== undefined) {
    st.auto = true
    st.step = 'result'
    st.text = ''
    if (t.exercise._tag === 'Choice') st.pick = t.exercise.answer
    else st.verdict = { ok: true, fixed: '', feedback: '', checked: false }
    st.log.push({ turn, player: t.plan.player, correct: false, auto: true, skipped: false })
    armAutoNext(c)
    return
  }
  const data = t.data
  if (data === undefined) return
  st.placed = identity(data.chunks.length)
  st.pick = data.quiz.answer
  st.auto = true
  st.step = 'result'
  st.wrong = []
  st.log.push({ turn, player: t.plan.player, correct: false, auto: true, skipped: false })
  armAutoNext(c)
}

const armAutoNext = (c: Ctx): void => {
  setDeadline(c, { kind: 'auto-next', at: c.now + AUTO_NEXT_MS, token: '' })
  clearDeadline(c, 'auto')
}

/**
 * Arms the auto-play of the active player when they are not online: the turn is
 * played for them after the grace period, or, when they left, after two seconds.
 */
const armAuto = (c: Ctx): void => {
  const st = c.state.story
  const existing = deadline(c, 'auto-next')
  const alreadyArmed = existing !== undefined && st.step === 'result' && st.auto
  if (alreadyArmed) return
  const p = activePlayer(c)
  if (st.phase !== 'playing' || p === undefined || on(c, p)) {
    clearDeadline(c, 'auto')
    return
  }
  const due = deadline(c, 'auto')
  const wait = p.left ? LEFT_GRACE_MS : GRACE_MS
  if (due === undefined || due.at > c.now + wait) {
    setDeadline(c, { kind: 'auto', at: c.now + wait, token: p.token })
  }
}

const startPlay = (c: Ctx): void => {
  const st = c.state.story
  st.phase = 'playing'
  st.log = []
  enterTurn(c, 0)
}

const AVATAR_EMOJIS = ['🦊', '🐼', '🐰', '🐱', '🐸', '🐻']

const startGrammar = (c: Ctx): void => {
  const st = c.state.story
  const point = st.point
  if (point === undefined) return
  const n = linesFor(st.players.length)
  st.error = ''
  st.phase = 'briefing'
  const characters: Array<Character> = st.players.map((p, i) => ({
    player: i,
    name: p.name,
    emoji: AVATAR_EMOJIS[i % AVATAR_EMOJIS.length] ?? '🦊',
    personality: '',
    speechStyle: '',
  }))
  const briefings: Array<Briefing> = st.players.map((_, i) => ({
    player: i,
    reading: '',
    readingEn: '',
    goal: '',
    teach: '',
    words: [],
  }))
  const linePlan = Array.from({ length: n }, (_, i) => ({
    index: i,
    player: i % Math.max(1, st.players.length),
    beat: '',
    grammar: point.pattern,
    mood: 'calm',
  }))
  st.plan = {
    scenario: { title: point.pattern, setting: '', premise: '', mood: 'calm' },
    characters,
    briefings,
    linePlan,
  }
  st.turns = linePlan.map((lp) => ({ status: 'pending' as const, plan: lp }))
  c.cancelPending([], st.genId)
  st.genId += 1
  // A turn's vocabulary follows the level of the player who answers it, so
  // each level and kind is asked for only the questions its turns need.
  const needs = new Map<
    string,
    { level: PlayerState['level']; kind: 'choice' | 'write'; count: number }
  >()
  for (let i = 0; i < n; i++) {
    const p = st.players[i % st.players.length]
    const level = p?.level ?? 'N5'
    const kind = exerciseKind(i)
    const key = `${level}/${kind}`
    const need = needs.get(key)
    if (need === undefined) needs.set(key, { level, kind, count: 1 })
    else need.count += 1
  }
  for (const need of needs.values()) {
    c.start(
      'grammar.exercises',
      {
        _tag: 'grammar.exercises',
        point,
        level: need.level,
        kind: need.kind,
        count: need.count,
        pool: `${point.id}@${need.level}`,
      },
      st.genId,
      { pool: `${point.id}@${need.level}/${need.kind}` },
    )
  }
}

/**
 * The lobby's start vote. When everyone connected is ready, the game starts: a
 * story with two or more, or a solo or grammar game alone. A grammar game
 * needs a chosen point. A finished briefing starts play.
 */
const checkStart = (c: Ctx): void => {
  const st = c.state.story
  if (st.phase !== 'lobby' && st.phase !== 'briefing') return
  const { ready, connected } = readyCount(c)
  let need = 1
  if (st.phase === 'lobby' && !st.solo && st.mode === 'story') need = 2
  if (connected < need || ready < connected) return
  if (st.phase === 'lobby' && st.mode === 'grammar' && st.point === undefined) {
    clearReady(st)
    return
  }
  if (st.phase === 'briefing') {
    startPlay(c)
    return
  }
  st.starts = st.starts.filter((t) => t >= c.now - 3_600_000)
  if (st.starts.length >= MAX_GAMES_PER_HOUR) {
    st.error = 'Too many games were started this hour. Try again later.'
    clearReady(st)
    return
  }
  st.starts.push(c.now)
  st.players = st.players.filter((p) => on(c, p))
  clearReady(st)
  c.cancelPending([], st.genId)
  st.genId += 1
  if (st.mode === 'grammar') {
    startGrammar(c)
    return
  }
  st.phase = 'generating'
  st.error = ''
  st.plan = undefined
  st.turns = []
  const infos: Array<PlayerInfo> = st.players.map((p, i) => {
    p.step = 0
    return { index: i, name: p.name, level: p.level, pos: p.pos }
  })
  const n = linesFor(infos.length)
  c.start('story.plan', { _tag: 'story.plan', players: infos, lines: n }, st.genId)
}

/** Checks after the grace whether a game that has not started is empty. */
const armAbandon = (c: Ctx): void => {
  const due = deadline(c, 'abandon')
  if (due === undefined || due.at > c.now + GRACE_MS) {
    setDeadline(c, { kind: 'abandon', at: c.now + GRACE_MS, token: '' })
  }
}

/** Returns a game that has not started to the lobby when no player is connected. */
const abandonIfEmpty = (c: Ctx): boolean => {
  const st = c.state.story
  if ((st.phase === 'generating' || st.phase === 'briefing') && readyCount(c).connected === 0) {
    toLobby(c, 'Everyone left before the game started.')
    return true
  }
  return false
}

// ── Deadlines ────────────────────────────────────────────────────────────────

const deadline = (c: Ctx, kind: Deadline['kind']): MutableDeadline | undefined =>
  c.state.deadlines.find((d) => d.kind === kind)

const clearDeadline = (c: Ctx, kind: Deadline['kind']): void => {
  c.state.deadlines = c.state.deadlines.filter((d) => d.kind !== kind)
}

const setDeadline = (c: Ctx, d: MutableDeadline): void => {
  clearDeadline(c, d.kind)
  c.state.deadlines.push(d)
}

/** The earliest time the host must call again, or null when nothing is due. */
export const nextWake = (state: TableState): number | null => {
  if (state.deadlines.length === 0) return null
  return Math.min(...state.deadlines.map((d) => d.at))
}

/** Runs the deadlines that are due. Returns whether a deadline changed the state. */
const runDue = (c: Ctx): boolean => {
  const due = c.state.deadlines.filter((d) => d.at <= c.now).sort((a, b) => a.at - b.at)
  let changed = false
  for (const d of due) {
    if (!c.state.deadlines.some((x) => x.kind === d.kind && x.at === d.at && x.token === d.token))
      continue
    if (fireDeadline(c, d)) changed = true
  }
  return changed
}

const fireDeadline = (c: Ctx, d: MutableDeadline): boolean => {
  const st = c.state.story
  switch (d.kind) {
    case 'auto': {
      if (st.phase !== 'playing') {
        clearDeadline(c, 'auto')
        return false
      }
      const p = activePlayer(c)
      const t = activeTurn(c)
      if (t === undefined) return false
      if (p !== undefined && on(c, p)) {
        clearDeadline(c, 'auto')
        return false
      }
      clearDeadline(c, 'auto')
      if (st.step === 'result') {
        enterTurn(c, st.turn + 1)
        return true
      }
      if (t.status !== 'ready') {
        // The line is still being written: wait for it.
        setDeadline(c, { kind: 'auto', at: c.now + LEFT_GRACE_MS, token: p?.token ?? '' })
        return false
      }
      autoFill(c, st.turn)
      return true
    }
    case 'auto-next': {
      clearDeadline(c, 'auto-next')
      if (st.phase !== 'playing' || st.step !== 'result' || !st.auto) return false
      enterTurn(c, st.turn + 1)
      return true
    }
    case 'lobby-drop': {
      const p = st.players.find((x) => x.token === d.token && !x.left)
      if (st.phase !== 'lobby' || p === undefined || on(c, p)) {
        clearDeadline(c, 'lobby-drop')
        return false
      }
      st.players = st.players.filter((x) => x !== p)
      st.solo = st.players.length === 1 && st.solo
      clearDeadline(c, 'lobby-drop')
      checkStart(c)
      return true
    }
    case 'abandon': {
      clearDeadline(c, 'abandon')
      return abandonIfEmpty(c)
    }
    case 'reading-drop': {
      clearDeadline(c, 'reading-drop')
      return dropReadingIfGone(c, d.token)
    }
    default:
      return false
  }
}

// ── Story intents ────────────────────────────────────────────────────────────

const maxName = (name: string): string => Array.from(name.trim()).slice(0, MAX_NAME_CHARS).join('')

const storyIntent = (c: Ctx, who: Viewer, intent: Intent): void => {
  const st = c.state.story
  const token = identityOf(who).token
  const moderator = (): boolean => canModerate(c.state, identityOf(who), 'story')
  const me = c.viewer(who)
  switch (intent._tag) {
    case 'story.join': {
      if (st.phase !== 'lobby') return
      const name = maxName(identityOf(who).name)
      if (name === '') return
      if (c.find(token)?.sockets === 0) return
      me.joinError = ''
      const busy = busyMessage(c, 'a story')
      if (busy !== '') {
        me.joinError = busy
        return
      }
      const { level, pos } = splitLevel(prefLevel(c, token))
      const existing = st.players.find((p) => p.token === token && !p.left)
      if (existing !== undefined) {
        existing.name = name
        existing.level = level
        existing.pos = pos
      } else {
        if (st.players.length >= MAX_PLAYERS) {
          me.joinError = 'The room is full'
          return
        }
        st.players.push({
          token,
          id: c.publicId(),
          name,
          level,
          pos,
          ready: false,
          left: false,
          gTab: '',
          step: 0,
        })
      }
      st.solo = st.players.length === 1 && st.solo
      clearReady(st)
      return
    }
    case 'story.leave': {
      const i = st.players.findIndex((p) => p.token === token && !p.left)
      const p = st.players[i]
      if (p === undefined) return
      if (st.phase === 'lobby') {
        st.players.splice(i, 1)
        st.solo = st.solo && st.players.length === 1
        checkStart(c)
      } else if (st.phase === 'finished') {
        return
      } else {
        p.left = true
        armAuto(c)
        if (st.phase === 'generating' || st.phase === 'briefing') armAbandon(c)
        if (p.ready) p.ready = false
        checkStart(c)
      }
      return
    }
    case 'story.ready': {
      const p = st.players.find((x) => x.token === token && !x.left)
      if (p === undefined || (st.phase !== 'lobby' && st.phase !== 'briefing')) return
      p.ready = !p.ready
      checkStart(c)
      return
    }
    case 'story.solo': {
      const p = st.players.find((x) => x.token === token && !x.left)
      if (
        p === undefined ||
        st.phase !== 'lobby' ||
        st.players.length !== 1 ||
        st.solo === intent.on
      )
        return
      st.solo = intent.on
      clearReady(st)
      return
    }
    case 'story.mode': {
      if (st.phase !== 'lobby' || !moderator() || st.mode === intent.mode) return
      st.mode = intent.mode
      clearReady(st)
      return
    }
    case 'story.readCheck': {
      if (st.phase !== 'lobby' || !moderator() || st.readCheck === intent.check) return
      st.readCheck = intent.check
      clearReady(st)
      return
    }
    case 'story.point': {
      const g = grammarById(intent.id)
      if (st.phase !== 'lobby' || !moderator() || g === undefined) return
      st.mode = 'grammar'
      st.point = g
      me.open = { ...me.open, pick: false }
      clearReady(st)
      return
    }
    case 'story.tab': {
      const p = st.players.find((x) => x.token === token && !x.left)
      if (p !== undefined && JLPT.some((l) => l === intent.tab)) p.gTab = intent.tab
      return
    }
    case 'story.level': {
      const lv = Math.max(0, Math.min(14, Math.trunc(intent.level)))
      me.pref = lv
      const p = st.players.find((x) => x.token === token && !x.left)
      if (p !== undefined && st.phase === 'lobby') {
        const { level, pos } = splitLevel(lv)
        if (p.level !== level || p.pos !== pos) {
          p.level = level
          p.pos = pos
          clearReady(st)
        }
      }
      return
    }
    case 'story.brief': {
      const p = st.players.find((x) => x.token === token && !x.left)
      if (p === undefined || st.phase !== 'briefing') return
      p.step = Math.max(0, Math.min(2, p.step + Math.trunc(intent.delta)))
      return
    }
    case 'story.open': {
      me.open = { ...intent.open }
      return
    }
    case 'story.furi': {
      me.hideFuri = !me.hideFuri
      return
    }
    case 'story.startNow': {
      if (st.phase === 'briefing' && moderator()) startPlay(c)
      return
    }
    case 'story.abort': {
      if (!moderator() || st.phase === 'lobby' || st.phase === 'finished') return
      toLobby(c, 'The host ended the game.')
      return
    }
    case 'story.kick': {
      if (st.phase !== 'lobby' || !moderator()) return
      const i = st.players.findIndex((p) => p.id === intent.id && p.token !== token)
      if (i < 0) return
      st.players.splice(i, 1)
      st.solo = st.players.length === 1 && st.solo
      checkStart(c)
      return
    }
    case 'story.reset': {
      if (st.phase !== 'finished') return
      toLobby(c, '')
      return
    }
    case 'story.close': {
      if (st.phase !== 'finished') return
      toLobby(c, '')
      st.players = []
      return
    }
    case 'story.skip': {
      const p = activePlayer(c)
      const t = activeTurn(c)
      if (p === undefined || p.token === token || !moderator() || t === undefined) return
      if (st.step === 'result') {
        enterTurn(c, st.turn + 1)
      } else if (t.status === 'ready' && st.step !== 'hearing') {
        autoFill(c, st.turn)
      }
      return
    }
    case 'story.begin': {
      withAct(c, token, 'scene', (t) => {
        const data = t.data
        if (data === undefined) return
        const n = data.chunks.length
        const base = identity(n)
        let bank = base
        for (let attempt = 0; attempt < 30; attempt++) {
          const a = [...base]
          for (let i = n - 1; i > 0; i--) {
            const j = Math.floor(c.next() * (i + 1))
            const x = a[i] ?? 0
            a[i] = a[j] ?? 0
            a[j] = x
          }
          bank = a
          if (!acceptedOrder(data, a)) break
        }
        st.bank = bank
        st.placed = []
        st.wrong = []
        st.step = 'reorder'
      })
      return
    }
    case 'story.place': {
      withAct(c, token, 'reorder', (t) => {
        const data = t.data
        if (data === undefined) return
        const k = intent.chunk
        if (k >= 0 && k < data.chunks.length && !st.placed.includes(k)) {
          st.placed.push(k)
          st.wrong = []
        }
      })
      return
    }
    case 'story.unplace': {
      withAct(c, token, 'reorder', () => {
        const at = st.placed.indexOf(intent.chunk)
        if (at >= 0) {
          st.placed.splice(at, 1)
          st.wrong = []
        }
      })
      return
    }
    case 'story.confirm': {
      withAct(c, token, 'reorder', (t) => {
        const data = t.data
        if (data === undefined || st.placed.length !== data.chunks.length) return
        if (acceptedOrder(data, st.placed)) {
          st.wrong = []
          st.step = readCheckOf(st) === 'after' ? 'quiz' : 'reading'
          return
        }
        let best = data.acceptedOrders[0] ?? []
        let bestMiss = 1 << 30
        for (const a of data.acceptedOrders) {
          let miss = 0
          for (let k = 0; k < a.length; k++) if (a[k] !== st.placed[k]) miss++
          if (miss < bestMiss) {
            best = a
            bestMiss = miss
          }
        }
        const wrong: Array<number> = []
        for (let k = 0; k < best.length; k++) {
          const chunk = st.placed[k]
          if (best[k] !== chunk && chunk !== undefined && !wrong.includes(chunk)) wrong.push(chunk)
        }
        st.wrong = wrong
      })
      return
    }
    case 'story.readDone': {
      const p = activePlayer(c)
      if (p === undefined || p.token !== token || !readingStep(st.step)) return
      if (readCheckOf(st) === 'after') enterTurn(c, st.turn + 1)
      else st.step = 'quiz'
      return
    }
    case 'story.reading': {
      const t = activeTurn(c)
      const p = activePlayer(c)
      if (t === undefined || t.data === undefined || t.status !== 'ready') return
      if (
        p === undefined ||
        p.token !== token ||
        st.step !== 'reading' ||
        readCheckOf(st) === 'off'
      )
        return
      const wav = decodeBase64(intent.wavBase64)
      if (wav === null || wav.length <= 44 || wav.length > MAX_CLIP_BYTES) return
      if (String.fromCharCode(wav[0] ?? 0, wav[1] ?? 0, wav[2] ?? 0, wav[3] ?? 0) !== 'RIFF') return
      st.step = 'hearing'
      st.pron = undefined
      c.start(
        'reading.judge',
        {
          _tag: 'reading.judge',
          sentence: t.data,
          level: p.level,
          pos: p.pos,
          wavBase64: intent.wavBase64,
        },
        st.genId,
        { turn: st.turn },
      )
      return
    }
    case 'story.answer': {
      const t = activeTurn(c)
      const p = activePlayer(c)
      if (
        t === undefined ||
        t.status !== 'ready' ||
        p === undefined ||
        p.token !== token ||
        st.step !== 'quiz'
      )
        return
      const o = intent.option
      if (t.exercise !== undefined) {
        if (t.exercise._tag !== 'Choice') return
        if (o < 0 || o >= t.exercise.options.length) return
        st.pick = o
        st.step = 'result'
        st.log.push({
          turn: st.turn,
          player: t.plan.player,
          correct: o === t.exercise.answer,
          auto: false,
          skipped: false,
        })
        armAutoNextIfAbsent(c)
        return
      }
      const data = t.data
      if (data === undefined || o < 0 || o >= data.quiz.options.length) return
      st.pick = o
      st.step = 'result'
      st.log.push({
        turn: st.turn,
        player: t.plan.player,
        correct: o === data.quiz.answer,
        auto: false,
        skipped: false,
      })
      armAutoNextIfAbsent(c)
      return
    }
    case 'story.next': {
      withAct(c, token, 'result', () => {
        if (readCheckOf(st) === 'after') {
          st.step = 'reading'
          return
        }
        enterTurn(c, st.turn + 1)
      })
      return
    }
    case 'story.write': {
      const text = Array.from(intent.text.trim()).slice(0, MAX_ANSWER_CHARS).join('')
      const t = activeTurn(c)
      const p = activePlayer(c)
      if (text === '' || t === undefined || t.exercise === undefined || t.exercise._tag !== 'Write')
        return
      if (p === undefined || p.token !== token || st.step !== 'write' || t.status !== 'ready')
        return
      const point = st.point
      if (point === undefined) return
      st.text = text
      st.step = 'judging'
      c.start(
        'grammar.judge',
        { _tag: 'grammar.judge', point, exercise: t.exercise, answer: text },
        st.genId,
        { turn: st.turn },
      )
      return
    }
    case 'story.report': {
      const t = activeTurn(c)
      if (
        t === undefined ||
        t.exercise === undefined ||
        st.mode !== 'grammar' ||
        st.step !== 'result'
      )
        return
      if (!st.players.some((p) => p.token === token && !p.left)) return
      // Go's Report: once per question per game, it drops the question from its pool.
      if (st.reports.includes(t.exercise.id) || st.point === undefined) return
      st.reports.push(t.exercise.id)
      c.start(
        'grammar.report',
        {
          _tag: 'grammar.report',
          pool: `${st.point.id}@${t.exercise.level}`,
          exerciseId: t.exercise.id,
        },
        st.genId,
      )
      return
    }
    case 'profile.level': {
      if (me.admin || me.userId === null || me.profileLevel === intent.level) return
      me.profileLevel = intent.level
      c.start(
        'profile.level',
        { _tag: 'profile.level', userId: me.userId, level: intent.level },
        st.genId,
      )
      return
    }
    default:
      return
  }
}

/** After a player answers while already offline, the off switch still moves on after the grace. */
const armAutoNextIfAbsent = (c: Ctx): void => {
  const st = c.state.story
  const p = activePlayer(c)
  if (st.step === 'result' && (p === undefined || !on(c, p))) {
    setDeadline(c, { kind: 'auto-next', at: c.now + GRACE_MS, token: p?.token ?? '' })
  }
}

const withAct = (c: Ctx, token: string, step: Step, fn: (t: MutableStoryTurn) => void): void => {
  const st = c.state.story
  const t = activeTurn(c)
  const p = activePlayer(c)
  if (
    t === undefined ||
    p === undefined ||
    p.token !== token ||
    st.step !== step ||
    t.status !== 'ready'
  )
    return
  fn(t)
}

/** Why a story, a reading, or a join cannot start now: one activity at the table at a time. */
const busyMessage = (c: Ctx, what: 'a story' | 'a reading'): string => {
  const st = c.state.story
  const rd = c.state.read
  if (what !== 'a story' && st.phase !== 'lobby')
    return `A story is under way. Start ${what} when it ends.`
  if (what !== 'a reading' && rd.phase !== 'lobby')
    return `A reading is under way. Start ${what} when it ends.`
  return ''
}

// ── Reading intents ──────────────────────────────────────────────────────────

const readOn = (c: Ctx, p: MutableReader): boolean => !p.left && c.online(p.token)

/** The reader of sentence i: readers take turns, and those who left are skipped. */
const readerOf = (c: Ctx, i: number): MutableReader | undefined => {
  const seated = c.state.read.readers.filter((p) => !p.left)
  if (seated.length === 0) return undefined
  return seated[i % seated.length]
}

const prefsOf = (c: Ctx, token: string): ReadPrefs => {
  const found = c.state.read.prefs.find((p) => p.token === token)
  if (found !== undefined) return found.prefs
  const made: ReadPrefs = { ...DEFAULT_READ_PREFS }
  c.state.read.prefs.push({ token, prefs: { ...made } })
  return made
}

/** Changes one viewer's reading prefs on the stored copy. */
const setPrefs = (c: Ctx, token: string, change: (prefs: MutableReadPrefs) => void): void => {
  prefsOf(c, token)
  const found = c.state.read.prefs.find((p) => p.token === token)
  if (found !== undefined) change(found.prefs)
}

const readToLobby = (c: Ctx, message: string): void => {
  const rd = c.state.read
  c.cancelPending([], rd.genId)
  rd.genId += 1
  rd.phase = 'lobby'
  rd.error = message
  rd.source = ''
  rd.sentences = []
  rd.current = 0
  rd.stuck = []
  rd.looks = []
  rd.readers = rd.readers.filter((p) => readOn(c, p))
  for (const p of rd.prefs) p.prefs = { ...p.prefs, peek: -1 }
}

const readFinish = (c: Ctx): void => {
  const rd = c.state.read
  c.cancelPending([], rd.genId)
  rd.genId += 1
  rd.phase = 'finished'
  for (const p of rd.prefs) p.prefs = { ...p.prefs, peek: -1 }
  // Save each reader's looked-up words to their profile, most looked up first.
  const byToken = new Map<string, Map<string, { jp: string; reading: string; en: string }>>()
  for (const look of lookedIds(rd)) {
    const w = wordAt(rd, look)
    if (w === undefined) continue
    const entry = rd.looks.find((l) => l.word === look)
    if (entry === undefined) continue
    for (const token of entry.tokens) {
      const list =
        byToken.get(token) ?? new Map<string, { jp: string; reading: string; en: string }>()
      const jp = wordText(w)
      if (!list.has(jp)) list.set(jp, { jp, reading: wordReading(w), en: w.gloss })
      byToken.set(token, list)
    }
  }
  for (const [token, words] of byToken) {
    const v = c.find(token)
    if (v === undefined || v.userId === null || v.admin) continue
    c.start(
      'profile.lookups',
      { _tag: 'profile.lookups', userId: v.userId, words: [...words.values()] },
      rd.genId,
    )
  }
}

const wordAt = (rd: MutableRead, id: number) => {
  const sent = rd.sentences[wordSent(id)]
  return sent?.annotation?.words[wordPos(id)]
}

/** The looked-up word ids, most looked up first, then by id. */
export const lookedIds = (rd: MutableRead | TableState['read']): Array<number> =>
  rd.looks
    .filter((l) => rd.sentences[wordSent(l.word)]?.annotation !== undefined)
    .map((l) => l.word)
    .sort((a, b) => {
      const ca = rd.looks.find((l) => l.word === a)?.tokens.length ?? 0
      const cb = rd.looks.find((l) => l.word === b)?.tokens.length ?? 0
      return cb - ca || a - b
    })

const readEmptyCheck = (c: Ctx): boolean => {
  if (c.state.read.readers.some((p) => readOn(c, p))) return false
  readToLobby(c, '')
  c.state.read.readers = []
  c.state.read.source = ''
  return true
}

/** Returns whether the reader was dropped. */
const dropReadingIfGone = (c: Ctx, token: string): boolean => {
  const rd = c.state.read
  const p = rd.readers.find((x) => x.token === token && !x.left)
  if (p === undefined || readOn(c, p)) return false
  if (rd.phase === 'lobby') rd.readers = rd.readers.filter((q) => q !== p)
  else readEmptyCheck(c)
  return true
}

const readIntent = (c: Ctx, who: Viewer, intent: Intent): void => {
  const rd = c.state.read
  const token = identityOf(who).token
  const moderator = (): boolean => canModerate(c.state, identityOf(who), 'read')
  switch (intent._tag) {
    case 'read.join': {
      if (rd.phase !== 'lobby') return
      const busy = busyMessage(c, 'a reading')
      if (busy !== '') {
        rd.error = busy
        return
      }
      const existing = rd.readers.find((p) => p.token === token && !p.left)
      if (existing === undefined) {
        if (rd.readers.length >= MAX_PLAYERS) {
          rd.error = 'The table is full'
          return
        }
        const name = maxName(identityOf(who).name)
        const step = levelIndex(identityOf(who).level)
        rd.readers.push({
          token,
          name: name === '' ? 'Admin' : name,
          level: step >= 0 ? step : 0,
          left: false,
          read: 0,
          stuck: 0,
        })
      }
      rd.error = ''
      return
    }
    case 'read.start': {
      if (rd.phase !== 'lobby' || !moderator()) return
      let text = Array.from(intent.text.trim()).slice(0, MAX_READ_CHARS).join('').trim()
      rd.source = text
      let raw = splitSentences(text)
      if (raw.length === 0) {
        rd.error = 'Paste a Japanese text first.'
        return
      }
      if (raw.length > MAX_READ_SENTENCES) raw = raw.slice(0, MAX_READ_SENTENCES)
      let low = 14
      for (const p of rd.readers) low = Math.min(low, p.level)
      const level = splitLevel(low).level
      rd.sentences = raw.map((r) => ({ raw: r }))
      rd.current = 0
      rd.error = ''
      rd.stuck = []
      rd.looks = []
      for (const p of rd.readers) {
        p.read = 0
        p.stuck = 0
      }
      for (const p of rd.prefs) p.prefs = { ...p.prefs, peek: -1 }
      rd.phase = 'annotating'
      c.cancelPending([], rd.genId)
      rd.genId += 1
      for (let from = 0; from < raw.length; from += READ_BATCH) {
        c.start(
          'reading.annotate',
          { _tag: 'reading.annotate', sentences: raw.slice(from, from + READ_BATCH), level },
          rd.genId,
          { from, count: Math.min(READ_BATCH, raw.length - from) },
        )
      }
      return
    }
    case 'read.done': {
      if (rd.phase !== 'reading' || rd.current >= rd.sentences.length) return
      const cur = rd.sentences[rd.current]
      if (cur === undefined || cur.annotation === undefined) return
      const p = readerOf(c, rd.current)
      if (p === undefined || (p.token !== token && !moderator())) return
      if (p.token === token) p.read += 1
      rd.current += 1
      rd.stuck = []
      if (rd.current >= rd.sentences.length) readFinish(c)
      return
    }
    case 'read.end': {
      if (!moderator()) return
      if (rd.phase === 'annotating') readToLobby(c, '')
      else if (rd.phase === 'reading') readFinish(c)
      return
    }
    case 'read.tap': {
      if (rd.phase !== 'reading') return
      const id = intent.id
      const si = wordSent(id)
      const wi = wordPos(id)
      const w = rd.sentences[si]?.annotation?.words[wi]
      if (w === undefined) return
      const readable = w.segs.some((s) => (s.reading ?? '') !== '') || w.gloss !== ''
      if (!readable) return
      if (prefsOf(c, token).peek === id) {
        setPrefs(c, token, (p) => {
          p.peek = -1
        })
        return
      }
      // On their own turn a reader's first tap marks the word stuck for the whole table.
      const cur = readerOf(c, rd.current)
      if (si === rd.current && cur !== undefined && cur.token === token) {
        if (!rd.stuck.some((x) => x.word === id)) {
          rd.stuck.push({ word: id, name: cur.name })
          cur.stuck += 1
          return
        }
      }
      setPrefs(c, token, (p) => {
        p.peek = id
      })
      if (rd.readers.some((p) => p.token === token && !p.left)) {
        const look = rd.looks.find((l) => l.word === id)
        if (look === undefined) rd.looks.push({ word: id, tokens: [token] })
        else if (!look.tokens.includes(token)) look.tokens.push(token)
      }
      return
    }
    case 'read.furi': {
      setPrefs(c, token, (p) => {
        p.furi = intent.furi
      })
      return
    }
    case 'read.grammar': {
      setPrefs(c, token, (p) => {
        p.grammar = intent.on
      })
      return
    }
    case 'read.en': {
      setPrefs(c, token, (p) => {
        p.en = intent.on
      })
      return
    }
    case 'read.leave': {
      const i = rd.readers.findIndex((p) => p.token === token && !p.left)
      const p = rd.readers[i]
      if (p === undefined) return
      if (rd.phase === 'lobby') rd.readers.splice(i, 1)
      else p.left = true
      if (rd.phase !== 'lobby') readEmptyCheck(c)
      return
    }
    case 'read.close': {
      if (rd.phase !== 'finished') return
      readToLobby(c, '')
      rd.readers = []
      rd.source = ''
      return
    }
    case 'read.again': {
      if (rd.phase !== 'finished') return
      readToLobby(c, '')
      rd.source = ''
      return
    }
    default:
      return
  }
}

// ── Job results ──────────────────────────────────────────────────────────────

const decodePlan = (value: unknown): Plan | undefined => {
  const r = Schema.decodeUnknownResult(Plan)(value)
  return r._tag === 'Success' ? r.success : undefined
}

const decodeLine = (value: unknown): LineData | undefined => {
  const r = Schema.decodeUnknownResult(LineData)(value)
  return r._tag === 'Success' ? r.success : undefined
}

const decodeVerdict = (value: unknown): Verdict | undefined => {
  const r = Schema.decodeUnknownResult(Verdict)(value)
  return r._tag === 'Success' ? r.success : undefined
}

const decodePron = (value: unknown): Pron | undefined => {
  const r = Schema.decodeUnknownResult(Pron)(value)
  return r._tag === 'Success' ? r.success : undefined
}

const decodeExercises = (value: unknown): Array<Exercise> | undefined => {
  const r = Schema.decodeUnknownResult(Schema.Array(Exercise))(value)
  return r._tag === 'Success' ? [...r.success] : undefined
}

const decodeAnnotations = (value: unknown): Array<ReadingSentence> | undefined => {
  const r = Schema.decodeUnknownResult(AnnotationResult)(value)
  return r._tag === 'Success' ? [...r.success] : undefined
}

const jobDone = (c: Ctx, id: string, tag: JobDone['tag'], result: unknown): void => {
  if (c.state.finished.includes(id)) return
  const pending = c.state.pending.find((p) => p.id === id)
  if (pending === undefined) return
  c.cancel(id)
  switch (tag) {
    case 'story.plan': {
      if (pending.gen !== c.state.story.genId || c.state.story.phase !== 'generating') return
      const plan = decodePlan(result)
      if (plan === undefined) {
        toLobby(c, 'Story generation failed: the plan did not have the expected shape')
        return
      }
      applyPlan(c, plan)
      return
    }
    case 'story.line': {
      if (pending.gen !== c.state.story.genId) return
      const data = decodeLine(result)
      applyLine(c, pending.turn, data === undefined ? null : data)
      return
    }
    case 'grammar.exercises': {
      if (pending.gen !== c.state.story.genId) return
      applyGrammar(c, pending, decodeExercises(result))
      return
    }
    case 'grammar.judge': {
      const st = c.state.story
      if (pending.gen !== st.genId || pending.turn !== st.turn || st.step !== 'judging') return
      const v = decodeVerdict(result)
      if (v === undefined) return
      st.verdict = v
      st.step = 'result'
      const t = st.turns[pending.turn]
      st.log.push({
        turn: st.turn,
        player: t?.plan.player ?? 0,
        correct: v.ok,
        auto: false,
        skipped: !v.checked,
      })
      armAutoNextIfAbsent(c)
      return
    }
    case 'reading.judge': {
      const st = c.state.story
      if (pending.gen !== st.genId || pending.turn !== st.turn || st.step !== 'hearing') return
      const v = decodePron(result)
      if (v === undefined) return
      st.pron = v
      st.step = 'heard'
      return
    }
    case 'reading.annotate': {
      const rd = c.state.read
      if (pending.gen !== rd.genId) return
      if (rd.phase !== 'annotating' && rd.phase !== 'reading') return
      const from = pending.from ?? -1
      const count = pending.count ?? 0
      if (from < 0 || count <= 0) return
      const raw = rd.sentences.slice(from, from + count).map((s) => s.raw)
      const decoded = decodeAnnotations(result)
      const checked =
        decoded === undefined
          ? { ok: false as const, error: 'bad shape' }
          : checkAnnotation(decoded, raw)
      if (!checked.ok) {
        readToLobby(c, 'The text could not be annotated. Try again, or try a shorter text.')
        return
      }
      checked.value.forEach((annotation, k) => {
        const sent = rd.sentences[from + k]
        if (sent !== undefined) sent.annotation = annotation
      })
      if (rd.phase === 'annotating' && rd.sentences[0]?.annotation !== undefined)
        rd.phase = 'reading'
      return
    }
    case 'grammar.report':
    case 'profile.level':
    case 'profile.lookups':
      return
    default:
      return
  }
}

const applyPlan = (c: Ctx, plan: Plan): void => {
  const st = c.state.story
  const players = st.players.length
  const n = linesFor(players)
  const checked = checkPlan(plan, players, n)
  if (!checked.ok) {
    toLobby(c, `Story generation failed: ${checked.error}`)
    return
  }
  const good = checked.value
  st.plan = good
  st.turns = good.linePlan.map((lp) => ({ status: 'pending' as const, plan: lp }))
  st.phase = 'briefing'
  const infos: Array<PlayerInfo> = st.players.map((p, i) => ({
    index: i,
    name: p.name,
    level: p.level,
    pos: p.pos,
  }))
  for (let i = 0; i < n; i++) {
    const lp = good.linePlan[i]
    if (lp === undefined) continue
    const info = infos[lp.player]
    if (info === undefined) continue
    c.start(
      'story.line',
      {
        _tag: 'story.line',
        player: info,
        line: lp,
        characters: good.characters,
        briefings: good.briefings,
        total: n,
      },
      st.genId,
      { turn: i },
    )
  }
}

/** Applies one line result, or its failure when `data` is null. */
const applyLine = (c: Ctx, turn: number, data: LineData | null): void => {
  const st = c.state.story
  if (st.phase !== 'generating' && st.phase !== 'briefing' && st.phase !== 'playing') return
  const t = st.turns[turn]
  if (t === undefined || t.status !== 'pending') return
  let good: LineData | null = null
  if (data !== null) {
    const checked = checkLine(data)
    if (checked.ok) {
      const level = st.players[t.plan.player]?.level ?? 'N5'
      const levelOk = checkLineLevel(checked.value, level)
      if (levelOk.ok) good = checked.value
    }
  }
  if (good === null) {
    t.status = 'failed'
    if (st.phase === 'playing' && st.step === 'scene' && st.turn === turn) enterTurn(c, turn)
    return
  }
  t.status = 'ready'
  t.data = good
  if (st.phase === 'playing' && st.step === 'scene' && st.turn === turn) enterTurn(c, turn)
}

/** Applies a grammar question batch: fills the pending turns of that pool, in turn order. */
const applyGrammar = (c: Ctx, pending: MutablePending, exs: Array<Exercise> | undefined): void => {
  const st = c.state.story
  if (st.phase === 'lobby' || st.phase === 'finished') return
  const point = st.point
  if (point === undefined) return
  const list = [...(exs ?? [])]
  const [poolId, kind] =
    pending.pool === undefined ? [undefined, undefined] : splitPool(pending.pool)
  if (poolId !== undefined && kind !== undefined) {
    for (let i = 0; i < st.turns.length; i++) {
      const t = st.turns[i]
      const p = st.players[t?.plan.player ?? -1]
      if (t === undefined || p === undefined || t.status !== 'pending') continue
      if (exerciseKind(i) !== kind) continue
      if (`${point.id}@${p.level}` !== poolId) continue
      const ex = list.shift()
      if (ex === undefined) break
      if (ex._tag !== (kind === 'write' ? 'Write' : 'Choice')) continue
      t.exercise = ex
      t.status = 'ready'
    }
  } else {
    for (let i = 0; i < st.turns.length && list.length > 0; i++) {
      const t = st.turns[i]
      if (t === undefined || t.status !== 'pending') continue
      const ex = list.shift()
      if (ex === undefined) break
      t.exercise = ex
      t.status = 'ready'
    }
  }
  // When every question job of the game has answered and no turn has a question, the game cannot start.
  const stillPending = c.state.pending.some(
    (p) => p.tag === 'grammar.exercises' && p.gen === pending.gen,
  )
  const anyTurn = st.turns.some((t) => t.status === 'ready')
  if (!stillPending && !anyTurn) {
    toLobby(c, 'Question generation failed: no questions could be written')
    return
  }
  // A game whose first question arrived while it plays opens that turn.
  if (st.phase === 'playing' && st.step === 'scene' && st.mode === 'grammar') enterTurn(c, st.turn)
}

const splitPool = (pool: string): [string | undefined, 'choice' | 'write' | undefined] => {
  const slash = pool.lastIndexOf('/')
  if (slash < 0) return [undefined, undefined]
  const kind = pool.slice(slash + 1)
  return [pool.slice(0, slash), kind === 'write' ? 'write' : 'choice']
}

const jobFailed = (c: Ctx, id: string, _reason: string, message: string): void => {
  if (c.state.finished.includes(id)) return
  const pending = c.state.pending.find((p) => p.id === id)
  if (pending === undefined) return
  c.cancel(id)
  switch (pending.tag) {
    case 'story.plan':
      if (pending.gen === c.state.story.genId && c.state.story.phase === 'generating') {
        toLobby(c, `Story generation failed: ${message}`)
      }
      return
    case 'story.line':
      if (pending.gen === c.state.story.genId) applyLine(c, pending.turn, null)
      return
    case 'grammar.exercises':
      applyGrammar(c, pending, [])
      return
    case 'grammar.judge': {
      const st = c.state.story
      if (pending.gen !== st.genId || st.step !== 'judging') return
      // No one could check the answer: it earns no star and counts as skipped.
      const v: Verdict = {
        ok: false,
        fixed: '',
        feedback: 'No one could check this answer. Compare it with the model answer.',
        checked: false,
      }
      st.verdict = v
      st.step = 'result'
      const t = st.turns[st.turn]
      st.log.push({
        turn: st.turn,
        player: t?.plan.player ?? 0,
        correct: false,
        auto: false,
        skipped: true,
      })
      return
    }
    case 'reading.judge': {
      const st = c.state.story
      if (pending.gen !== st.genId || st.step !== 'hearing') return
      st.pron = { score: 0, heard: '', summary: '', tips: [], checked: false }
      st.step = 'heard'
      return
    }
    case 'reading.annotate': {
      const rd = c.state.read
      if (pending.gen !== rd.genId) return
      if (rd.phase === 'annotating' || rd.phase === 'reading') {
        readToLobby(c, 'The text could not be annotated. Try again, or try a shorter text.')
      }
      return
    }
    default:
      return
  }
}

// ── Connect, disconnect, and the settle loop ─────────────────────────────────

const connect = (c: Ctx, viewer: Viewer): void => {
  const v = c.viewer(viewer)
  const id = identityOf(viewer)
  v.name = id.name
  v.admin = id.admin
  v.userId = id.userId
  v.profileLevel = id.level
  v.sockets += 1
  v.joinError = ''
  // A player who came back keeps the turns the game plays for them once it can.
  const st = c.state.story
  if (st.phase === 'lobby') {
    const p = st.players.find((x) => x.token === v.token && !x.left)
    if (p !== undefined) checkStart(c)
  } else if (st.phase === 'briefing') {
    checkStart(c)
  } else if (st.phase === 'playing') {
    const p = st.players.find((x) => x.token === v.token && !x.left)
    if (p !== undefined && p.ready) checkStart(c)
  }
}

const disconnect = (c: Ctx, viewer: Viewer): void => {
  const v = c.find(identityOf(viewer).token)
  if (v === undefined) return
  v.sockets = Math.max(0, v.sockets - 1)
  if (v.sockets > 0) return
  const st = c.state.story
  const rd = c.state.read
  const player = st.players.find((x) => x.token === v.token && !x.left)
  if (player !== undefined) {
    if (st.phase === 'lobby')
      setDeadline(c, { kind: 'lobby-drop', at: c.now + LOBBY_DROP_MS, token: v.token })
    if (st.phase === 'playing') armAuto(c)
    if (st.phase === 'generating' || st.phase === 'briefing') armAbandon(c)
    checkStart(c)
  }
  const reader = rd.readers.find((x) => x.token === v.token && !x.left)
  if (reader !== undefined) {
    setDeadline(c, { kind: 'reading-drop', at: c.now + GRACE_MS, token: v.token })
  }
}

/** Runs the rules until nothing changes, then fires the deadlines whose time has come, until nothing changes. */
const settle = (c: Ctx): void => {
  for (let round = 0; round < 64; round++) {
    if (runDue(c)) continue
    const before = JSON.stringify(c.state)
    armAuto(c)
    if (JSON.stringify(c.state) !== before) continue
    return
  }
}

const act = (c: Ctx, viewer: Viewer, intent: Intent): void => {
  c.viewer(viewer)
  if (intent._tag.startsWith('read.')) readIntent(c, viewer, intent)
  else storyIntent(c, viewer, intent)
}

// ── Small utilities ──────────────────────────────────────────────────────────

/** Decodes base64 to bytes without a host API. Returns null on bad input. */
const decodeBase64 = (b64: string): Uint8Array | null => {
  const clean = b64.replace(/=+$/u, '')
  if (!/^[A-Za-z0-9+/]*$/u.test(clean) || clean.length % 4 === 1) return null
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const out: Array<number> = []
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i] ?? '')
    const b = chars.indexOf(clean[i + 1] ?? '')
    const cc = clean[i + 2] === undefined ? -1 : chars.indexOf(clean[i + 2] ?? '')
    const d = clean[i + 3] === undefined ? -1 : chars.indexOf(clean[i + 3] ?? '')
    if (a < 0 || b < 0) return null
    out.push((a << 2) | (b >> 4))
    if (cc >= 0) out.push(((b & 15) << 4) | (cc >> 2))
    if (cc >= 0 && d >= 0) out.push(((cc & 3) << 6) | d)
  }
  return Uint8Array.from(out)
}

// Re-exported for the view and the tests.
export { parseNotation }

import { Schema } from 'effect'
import {
  Exercise,
  GrammarPoint,
  LineData,
  LinePlan,
  Plan,
  Pron,
  ReadingSentence,
  Verdict,
} from '@monogatari/rpc/content'

/**
 * The table's live state. The `Table` Durable Object stores one of these and
 * feeds it to the engine. It holds every player's seat and game, so a viewer
 * never receives it as is: `view.ts` builds each viewer's `TableView` from it.
 */

/** Identifies a seated viewer by session: `u<id>` for a student, `a` for the admin or a visitor. */
export const Token = Schema.String
export type Token = typeof Token.Type

/** Milliseconds since the epoch. */
export const Millis = Schema.Finite
export type Millis = typeof Millis.Type

export const StoryPhase = Schema.Literals([
  'lobby',
  'generating',
  'briefing',
  'playing',
  'finished',
])
export type StoryPhase = typeof StoryPhase.Type

export const Mode = Schema.Literals(['story', 'grammar'])
export type Mode = typeof Mode.Type

export const ReadCheck = Schema.Literals(['off', 'before', 'after'])
export type ReadCheck = typeof ReadCheck.Type

export const Step = Schema.Literals([
  'scene',
  'reorder',
  'reading',
  'hearing',
  'heard',
  'quiz',
  'write',
  'judging',
  'result',
])
export type Step = typeof Step.Type

export const ReadPhase = Schema.Literals(['lobby', 'annotating', 'reading', 'finished'])
export type ReadPhase = typeof ReadPhase.Type

export const TurnStatus = Schema.Literals(['pending', 'ready', 'failed'])
export type TurnStatus = typeof TurnStatus.Type

export const LevelSlot = Schema.Struct({
  level: Schema.Literals(['N5', 'N4', 'N3', 'N2', 'N1']),
  pos: Schema.Literals(['lower', 'middle', 'upper']),
})
export type LevelSlot = typeof LevelSlot.Type

/** A viewer with a Room page open, as the table knows them. Kept after a disconnect so a rejoin keeps their switches. */
export const ViewerState = Schema.Struct({
  token: Token,
  /** The name the viewer joins with. */
  name: Schema.String,
  admin: Schema.Boolean,
  userId: Schema.NullOr(Schema.Int),
  /** The profile level label, such as `Mid N4`. Empty when unknown. */
  profileLevel: Schema.String,
  /** Open Room pages for this viewer. 0 means offline. */
  sockets: Schema.Int,
  /** The level step the viewer picked in this room, once they picked one. */
  pref: Schema.optionalKey(Schema.Int),
  /** The viewer hid furigana on their own page. */
  hideFuri: Schema.Boolean,
  /** The viewer's open boxes: the story log, the English, the translation, and the grammar picker. */
  open: Schema.Struct({
    log: Schema.Boolean,
    en: Schema.Boolean,
    tr: Schema.Boolean,
    pick: Schema.Boolean,
  }),
  /** Why this viewer's last join was refused, shown in the lobby until the next join. */
  joinError: Schema.String,
})
export type ViewerState = typeof ViewerState.Type

/** A seated story player. The seat stays when the player leaves mid-game so the lines keep their speakers. */
export const PlayerState = Schema.Struct({
  token: Token,
  /** Public handle for the kick intent. */
  id: Schema.String,
  name: Schema.String,
  level: Schema.Literals(['N5', 'N4', 'N3', 'N2', 'N1']),
  pos: Schema.Literals(['lower', 'middle', 'upper']),
  ready: Schema.Boolean,
  /** The player left the game and is now a watcher. */
  left: Schema.Boolean,
  /** The level tab open in the grammar picker. */
  gTab: Schema.String,
  /** The briefing step, 0 to 2. */
  step: Schema.Int,
})
export type PlayerState = typeof PlayerState.Type

/** One turn of the story, or one question of a grammar game. */
export const StoryTurn = Schema.Struct({
  status: TurnStatus,
  plan: LinePlan,
  /** The written line, in a story game. */
  data: Schema.optionalKey(LineData),
  /** The question, once it arrived, in a grammar game. */
  exercise: Schema.optionalKey(Exercise),
})
export type StoryTurn = typeof StoryTurn.Type

/** One finished turn's entry in the log. */
export const TurnLog = Schema.Struct({
  turn: Schema.Int,
  player: Schema.Int,
  correct: Schema.Boolean,
  auto: Schema.Boolean,
  skipped: Schema.Boolean,
})
export type TurnLog = typeof TurnLog.Type

export const StoryState = Schema.Struct({
  phase: StoryPhase,
  mode: Mode,
  /** A message for everyone: why the last game ended, or why the vote cannot start this one. */
  error: Schema.String,
  solo: Schema.Boolean,
  readCheck: ReadCheck,
  point: Schema.optionalKey(GrammarPoint),
  players: Schema.Array(PlayerState),
  plan: Schema.optionalKey(Plan),
  turns: Schema.Array(StoryTurn),
  /** The turn being played. */
  turn: Schema.Int,
  step: Step,
  /** The chunk indexes in shuffled order, during `reorder`. */
  bank: Schema.Array(Schema.Int),
  /** The chunk indexes the player placed, in order. */
  placed: Schema.Array(Schema.Int),
  /** The placed chunk indexes the last `confirm` marked wrong. */
  wrong: Schema.Array(Schema.Int),
  /** The option the player picked, or -1. */
  pick: Schema.Int,
  /** The current turn is played for an absent player. */
  auto: Schema.Boolean,
  log: Schema.Array(TurnLog),
  /** The grammar turn's typed answer. */
  text: Schema.String,
  /** The judge's verdict on the typed answer. */
  verdict: Schema.optionalKey(Verdict),
  /** The judge's verdict on the reading aloud. */
  pron: Schema.optionalKey(Pron),
  /** Grammar question ids that were reported; they are not asked again. */
  reports: Schema.Array(Schema.String),
  /** Story and grammar games started in the last hour, oldest first. */
  starts: Schema.Array(Millis),
  /** The game's generation, incremented when a game starts, ends, or returns to the lobby. Results from an older generation are dropped. */
  genId: Schema.Int,
})
export type StoryState = typeof StoryState.Type

/** A reader's seat in the reading group. */
export const ReaderState = Schema.Struct({
  token: Token,
  name: Schema.String,
  /** The reader's level step, 0 to 14. */
  level: Schema.Int,
  left: Schema.Boolean,
  /** Sentences this reader read aloud. */
  read: Schema.Int,
  /** Words this reader marked stuck on their own turn. */
  stuck: Schema.Int,
})
export type ReaderState = typeof ReaderState.Type

/** One viewer's help settings for the reading. */
export const ReadPrefs = Schema.Struct({
  furi: Schema.Literals(['all', 'above', 'off']),
  grammar: Schema.Boolean,
  en: Schema.Boolean,
  /** The word id whose meaning this viewer has open, or -1. */
  peek: Schema.Int,
})
export type ReadPrefs = typeof ReadPrefs.Type

export const DEFAULT_READ_PREFS: ReadPrefs = { furi: 'all', grammar: true, en: false, peek: -1 }

/** A sentence of the reading text. `annotation` stays unset until its batch arrives. */
export const ReadSentence = Schema.Struct({
  raw: Schema.String,
  annotation: Schema.optionalKey(ReadingSentence),
})
export type ReadSentence = typeof ReadSentence.Type

export const ReadState = Schema.Struct({
  phase: ReadPhase,
  error: Schema.String,
  source: Schema.String,
  readers: Schema.Array(ReaderState),
  sentences: Schema.Array(ReadSentence),
  /** The sentence being read. */
  current: Schema.Int,
  /** Stuck marks on the current sentence: word id to the name of who marked it. */
  stuck: Schema.Array(Schema.Struct({ word: Schema.Int, name: Schema.String })),
  /** Who looked up which word: word id to tokens, in the order they first looked. */
  looks: Schema.Array(Schema.Struct({ word: Schema.Int, tokens: Schema.Array(Token) })),
  prefs: Schema.Array(Schema.Struct({ token: Token, prefs: ReadPrefs })),
  /** The annotation run's generation, incremented to cancel one. */
  genId: Schema.Int,
})
export type ReadState = typeof ReadState.Type

export const JobTag = Schema.Literals([
  'story.plan',
  'story.line',
  'grammar.exercises',
  'grammar.report',
  'grammar.judge',
  'reading.judge',
  'reading.annotate',
  'profile.level',
  'profile.lookups',
])
export type JobTag = typeof JobTag.Type

/** A job the table waits on and what its result feeds. */
export const PendingJob = Schema.Struct({
  id: Schema.String,
  tag: JobTag,
  /** The story or reading generation the job started under. */
  gen: Schema.Int,
  /** The turn it was started for, or -1. */
  turn: Schema.Int,
  /** The grammar pool it fills, for a `grammar.exercises` job: `<point>@<level>/<kind>`. */
  pool: Schema.optionalKey(Schema.String),
  /** The reading batch it annotates, for a `reading.annotate` job: the first sentence and the count. */
  from: Schema.optionalKey(Schema.Int),
  count: Schema.optionalKey(Schema.Int),
})
export type PendingJob = typeof PendingJob.Type

export const DeadlineKind = Schema.Literals([
  'auto',
  'auto-next',
  'lobby-drop',
  'abandon',
  'reading-drop',
])
export type DeadlineKind = typeof DeadlineKind.Type

/** When the table next needs a wake-up. `token` names the viewer the drop belongs to. */
export const Deadline = Schema.Struct({
  kind: DeadlineKind,
  at: Millis,
  token: Schema.String,
})
export type Deadline = typeof Deadline.Type

export const TableState = Schema.Struct({
  viewers: Schema.Array(ViewerState),
  story: StoryState,
  read: ReadState,
  /** The jobs the table waits on. */
  pending: Schema.Array(PendingJob),
  /** The deadlines the state holds until their time comes. */
  deadlines: Schema.Array(Deadline),
  /** Job ids that finished or were cancelled, so a late result is ignored. The newest 256 are kept. */
  finished: Schema.Array(Schema.String),
  nextJob: Schema.Int,
  /** Counts the random draws the table has made, so each seat id and shuffle differs. */
  nonce: Schema.Int,
})
export type TableState = typeof TableState.Type

type Presence = {
  readonly viewers: ReadonlyArray<{ readonly token: string; readonly sockets: number }>
}
type Chair = { readonly token: string; readonly left: boolean }

/** A token has at least one open Room page. */
export const onlineOf = (state: Presence, token: string): boolean =>
  (state.viewers.find((v) => v.token === token)?.sockets ?? 0) > 0

/** The story host: the first online player. */
export const storyHost = <P extends Chair>(
  state: Presence & { readonly story: { readonly players: ReadonlyArray<P> } },
): P | undefined => state.story.players.find((p) => !p.left && onlineOf(state, p.token))

/** The reading host: the first online reader. */
export const readHost = <R extends Chair>(
  state: Presence & { readonly read: { readonly readers: ReadonlyArray<R> } },
): R | undefined => state.read.readers.find((r) => !r.left && onlineOf(state, r.token))

/**
 * The viewer may use an activity's host-only controls: they are its host, or
 * they are the admin, seated or not.
 */
export const canModerate = (
  state: Presence & {
    readonly story: { readonly players: ReadonlyArray<Chair> }
    readonly read: { readonly readers: ReadonlyArray<Chair> }
  },
  viewer: Readonly<{ token: string; admin: boolean }>,
  activity: 'story' | 'read',
): boolean =>
  viewer.admin ||
  (activity === 'story' ? storyHost(state) : readHost(state))?.token === viewer.token

const freshStory = (): StoryState => ({
  phase: 'lobby',
  mode: 'story',
  error: '',
  solo: false,
  readCheck: 'off',
  players: [],
  turns: [],
  turn: 0,
  step: 'scene',
  bank: [],
  placed: [],
  wrong: [],
  pick: -1,
  auto: false,
  log: [],
  text: '',
  reports: [],
  starts: [],
  genId: 0,
})

const freshRead = (): ReadState => ({
  phase: 'lobby',
  error: '',
  source: '',
  readers: [],
  sentences: [],
  current: 0,
  stuck: [],
  looks: [],
  prefs: [],
  genId: 0,
})

/** The table before anyone connects: the lobby, with nothing under way. */
export const initialTableState = (): TableState => ({
  viewers: [],
  story: freshStory(),
  read: freshRead(),
  pending: [],
  deadlines: [],
  finished: [],
  nextJob: 0,
  nonce: 0,
})

// ── Mutable mirror ───────────────────────────────────────────────────────────
// Schema types are deeply readonly. The engine edits a private copy and returns
// it as the next `TableState`, so the engine works on these mutable shapes.

/** Copies stay deeply readonly: content is replaced wholesale, never edited in place. */
type Immutable<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<Immutable<U>>
    : T extends object
      ? { readonly [K in keyof T]: Immutable<T[K]> }
      : T

type Content = Immutable<
  | Exercise
  | GrammarPoint
  | LineData
  | LinePlan
  | Plan
  | Pron
  | ReadingSentence
  | Verdict
  | {
      readonly player: number
      readonly name: string
      readonly emoji: string
      readonly goal: string
    }
>

type MutableDeep<T> =
  T extends ReadonlyArray<infer U>
    ? Array<MutableDeep<U>>
    : T extends Content
      ? T
      : T extends object
        ? { -readonly [K in keyof T as undefined extends T[K] ? never : K]: MutableDeep<T[K]> } & {
            -readonly [K in keyof T as undefined extends T[K] ? K : never]?:
              | MutableDeep<Exclude<T[K], undefined>>
              | undefined
          }
        : T

export type MutableViewer = MutableDeep<ViewerState>
export type MutablePlayer = MutableDeep<PlayerState>
export type MutableStoryTurn = MutableDeep<StoryTurn>
export type MutableTurnLog = MutableDeep<TurnLog>
export type MutableGrammarPoint = MutableDeep<GrammarPoint>
export type MutableVerdict = MutableDeep<Verdict>
export type MutablePron = MutableDeep<Pron>
export type MutableStory = MutableDeep<StoryState>
export type MutableReader = MutableDeep<ReaderState>
export type MutableReadPrefs = MutableDeep<ReadPrefs>
export type MutableReadSentence = MutableDeep<ReadSentence>
export type MutableRead = MutableDeep<ReadState>
export type MutablePending = MutableDeep<PendingJob>
export type MutableDeadline = MutableDeep<Deadline>
export type MutableState = MutableDeep<TableState>

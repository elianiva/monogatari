import { Schema } from 'effect'
import {
  Briefing,
  Character,
  Exercise,
  GrammarPoint,
  Level,
  LineData,
  LinePlan,
  Plan,
  Pron,
  ReadingSentence,
  Seg,
  Verdict,
  Word,
  WriteExercise,
} from './content.ts'

/**
 * The Room table wire contract. Every open Room page holds a WebSocket to the
 * one Table Durable Object. The socket sends an intent, and the table answers
 * with the `TableView` built for that viewer.
 *
 * A viewer is identified by the fields the API Worker forwards on the upgrade,
 * never by a token on the wire. The table keys a seat by session: a signed in
 * student is `u<id>` and the admin, or a visitor without a session, is `a`.
 */

export type {
  Exercise,
  GrammarPoint,
  Level,
  LineData,
  LinePlan,
  Plan,
  Pron,
  ReadingSentence,
  Seg,
  Verdict,
  Word,
}

export const MAX_PLAYERS = 6
export const MAX_GAMES_PER_HOUR = 10
export const MAX_READ_CHARS = 2000
export const MAX_READ_SENTENCES = 60
export const READ_BATCH = 5
export const MAX_ANSWER_CHARS = 120
export const MAX_CLIP_BYTES = 4 << 20
export const MAX_NAME_CHARS = 16
/** How long the game waits for an offline player before it plays their turn. */
export const GRACE_MS = 8_000
/** How long after the active player leaves before the game plays their turn. */
export const LEFT_GRACE_MS = 2_000
/** How long an open turn waits for its player to start. */
export const TURN_GRACE_MS = 1_500
/** How long an auto-played answer stays on screen before the next turn. */
export const AUTO_NEXT_MS = 4_000
/** How long a player whose page closed keeps their lobby seat. */
export const LOBBY_DROP_MS = 10_000

/** The signed-in person behind a socket, forwarded by the API Worker on the upgrade. */
export const Viewer = Schema.Struct({
  userId: Schema.NullOr(Schema.Int),
  admin: Schema.Boolean,
  /** The name the student joins with. */
  name: Schema.String,
  /** The profile level label, such as `Mid N4`, or `N4` for its middle step. Empty when unknown. */
  level: Schema.String,
})
export type Viewer = typeof Viewer.Type

export const identityOf = (
  viewer: Viewer,
): Readonly<{
  token: string
  name: string
  admin: boolean
  userId: number | null
  level: string
}> => ({
  token: viewer.userId === null ? 'a' : `u${viewer.userId}`,
  name: viewer.admin ? 'Admin' : viewer.name,
  admin: viewer.admin,
  userId: viewer.userId,
  level: viewer.admin ? '' : viewer.level,
})

export const Mode = Schema.Literals(['story', 'grammar'])
export type Mode = typeof Mode.Type

export const ReadCheck = Schema.Literals(['off', 'before', 'after'])
export type ReadCheck = typeof ReadCheck.Type

export const GrammarTab = Schema.Literals(['N5', 'N4', 'N3', 'N2', 'N1'])
export type GrammarTab = typeof GrammarTab.Type

export const FuriSetting = Schema.Literals(['all', 'above', 'off'])
export type FuriSetting = typeof FuriSetting.Type

// ── Intents ──────────────────────────────────────────────────────────────────
// Everything a viewer can do. The viewer comes from the socket, never from the
// intent. An out-of-range number is ignored or clamped the way the Go room did.

const StoryList = [
  Schema.TaggedStruct('story.join', {}),
  Schema.TaggedStruct('story.leave', {}),
  Schema.TaggedStruct('story.ready', {}),
  Schema.TaggedStruct('story.solo', { on: Schema.Boolean }),
  Schema.TaggedStruct('story.mode', { mode: Mode }),
  Schema.TaggedStruct('story.readCheck', { check: ReadCheck }),
  Schema.TaggedStruct('story.point', { id: Schema.String }),
  Schema.TaggedStruct('story.tab', { tab: GrammarTab }),
  Schema.TaggedStruct('story.level', { level: Schema.Int }),
  Schema.TaggedStruct('story.brief', { delta: Schema.Int }),
  Schema.TaggedStruct('story.open', {
    open: Schema.Struct({
      log: Schema.Boolean,
      en: Schema.Boolean,
      tr: Schema.Boolean,
      pick: Schema.Boolean,
    }),
  }),
  Schema.TaggedStruct('story.furi', {}),
  Schema.TaggedStruct('story.startNow', {}),
  Schema.TaggedStruct('story.abort', {}),
  Schema.TaggedStruct('story.kick', { id: Schema.String }),
  Schema.TaggedStruct('story.reset', {}),
  Schema.TaggedStruct('story.close', {}),
  Schema.TaggedStruct('story.skip', {}),
  Schema.TaggedStruct('story.begin', {}),
  Schema.TaggedStruct('story.place', { chunk: Schema.Int }),
  Schema.TaggedStruct('story.unplace', { chunk: Schema.Int }),
  Schema.TaggedStruct('story.confirm', {}),
  Schema.TaggedStruct('story.readDone', {}),
  /** A reading aloud as base64 WAV. */
  Schema.TaggedStruct('story.reading', { wavBase64: Schema.String }),
  Schema.TaggedStruct('story.answer', { option: Schema.Int }),
  Schema.TaggedStruct('story.next', {}),
  Schema.TaggedStruct('story.write', { text: Schema.String }),
  Schema.TaggedStruct('story.report', {}),
  /** Save a level the viewer picked in the lobby to their profile. */
  Schema.TaggedStruct('profile.level', { level: Level }),
] as const

const ReadList = [
  Schema.TaggedStruct('read.join', {}),
  Schema.TaggedStruct('read.leave', {}),
  Schema.TaggedStruct('read.close', {}),
  Schema.TaggedStruct('read.again', {}),
  Schema.TaggedStruct('read.start', { text: Schema.String }),
  Schema.TaggedStruct('read.done', {}),
  Schema.TaggedStruct('read.tap', { id: Schema.Int }),
  Schema.TaggedStruct('read.furi', { furi: FuriSetting }),
  Schema.TaggedStruct('read.grammar', { on: Schema.Boolean }),
  Schema.TaggedStruct('read.en', { on: Schema.Boolean }),
  Schema.TaggedStruct('read.end', {}),
] as const

export const TableIntent = Schema.Union([...StoryList, ...ReadList])
export type TableIntent = typeof TableIntent.Type
export type IntentOf<K extends TableIntent['_tag']> = Extract<TableIntent, { readonly _tag: K }>

// ── Jobs ─────────────────────────────────────────────────────────────────────
// The table asks for work with a job id. The host runs it with `packages/ai`
// or the store, then feeds back `JobDone` or `JobFailed` with the same id.
// A result for a job the table no longer waits for is ignored.

export const Reason = Schema.Literals([
  'cancelled',
  'stale',
  'timeout',
  'model',
  'store',
  'invalid',
  'unknown',
])
export type Reason = typeof Reason.Type

/** The name and level each player brings to a plan. The plan is written for them. */
export const PlayerInfo = Schema.Struct({
  index: Schema.Int,
  name: Schema.String,
  level: GrammarTab,
  pos: Schema.Literals(['lower', 'middle', 'upper']),
})
export type PlayerInfo = typeof PlayerInfo.Type

export const Job = Schema.Union([
  Schema.TaggedStruct('story.plan', { players: Schema.Array(PlayerInfo), lines: Schema.Int }),
  Schema.TaggedStruct('story.line', {
    /** Who speaks the line and at what level. */
    player: PlayerInfo,
    line: LinePlan,
    characters: Schema.Array(Character),
    briefings: Schema.Array(Briefing),
    total: Schema.Int,
  }),
  Schema.TaggedStruct('grammar.exercises', {
    point: GrammarPoint,
    level: GrammarTab,
    kind: Schema.Literals(['choice', 'write']),
    count: Schema.Int,
    /** The pool the host keeps for this point at this level. */
    pool: Schema.String,
  }),
  /** A player reported a question: drop it from its pool so it is never asked again. */
  Schema.TaggedStruct('grammar.report', {
    /** The pool the question came from: `<pointId>@<level>`, for every kind. */
    pool: Schema.String,
    exerciseId: Schema.String,
  }),
  Schema.TaggedStruct('grammar.judge', {
    point: GrammarPoint,
    exercise: WriteExercise,
    answer: Schema.String,
  }),
  Schema.TaggedStruct('reading.judge', {
    sentence: LineData,
    level: GrammarTab,
    pos: Schema.Literals(['lower', 'middle', 'upper']),
    /** The reading aloud, as base64 WAV. */
    wavBase64: Schema.String,
  }),
  Schema.TaggedStruct('reading.annotate', {
    sentences: Schema.Array(Schema.String),
    /** The lowest JLPT level of the readers, to pick words. */
    level: GrammarTab,
  }),
  Schema.TaggedStruct('profile.level', { userId: Schema.Int, level: Level }),
  Schema.TaggedStruct('profile.lookups', { userId: Schema.Int, words: Schema.Array(Word) }),
])
export type Job = typeof Job.Type
export type JobOf<K extends Job['_tag']> = Extract<Job, { readonly _tag: K }>

/** The result each job tag hands back. The table checks it before use. */
export interface JobResult {
  readonly 'story.plan': Plan
  readonly 'story.line': LineData
  readonly 'grammar.exercises': ReadonlyArray<Exercise>
  readonly 'grammar.report': null
  readonly 'grammar.judge': Verdict
  readonly 'reading.judge': Pron
  readonly 'reading.annotate': ReadonlyArray<ReadingSentence>
  readonly 'profile.level': null
  readonly 'profile.lookups': null
}
export type JobTag = keyof JobResult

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

/** A finished job: its tag names the shape of `result`. The host reports it as an event. */
export const JobDone = Schema.TaggedStruct('JobDone', {
  id: Schema.String,
  tag: JobTag,
  result: Schema.Unknown,
})
export type JobDone = typeof JobDone.Type

// ── Events into the table ────────────────────────────────────────────────────

export const TableEvent = Schema.Union([
  Schema.TaggedStruct('Connect', { viewer: Viewer }),
  Schema.TaggedStruct('Disconnect', { viewer: Viewer }),
  Schema.TaggedStruct('Intent', { viewer: Viewer, intent: TableIntent }),
  JobDone,
  Schema.TaggedStruct('JobFailed', {
    id: Schema.String,
    reason: Schema.Literals([
      'cancelled',
      'stale',
      'timeout',
      'model',
      'store',
      'invalid',
      'unknown',
    ]),
    message: Schema.String,
  }),
  Schema.TaggedStruct('Wake', {}),
])
export type TableEvent = typeof TableEvent.Type

// ── What one viewer sees ─────────────────────────────────────────────────────
// The views carry what the Room screens show and nothing private to another
// viewer: values under `you`, `me`, `mine`, or built from the viewer's own
// switches. A watcher (someone without a seat) sees the same view with `seated`
// false, and another player's turn reads `mine: false`.

/** One student with a seat. `id` is the public handle the kick intent names. */
export const Seat = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The seat's level step, 0 to 14. */
  step: Schema.Int,
  /** `lower`, `middle`, or `upper`, within the JLPT level. */
  pos: Schema.Literals(['lower', 'middle', 'upper']),
  /** The JLPT level, such as `N4`. */
  level: GrammarTab,
  ready: Schema.Boolean,
  /** False while the player has no open Room page. */
  online: Schema.Boolean,
  /** The first online player. */
  host: Schema.Boolean,
  /** This seat belongs to the viewer. */
  you: Schema.Boolean,
  /** The viewer can moderate (the host or the admin) and can remove this seat. */
  canKick: Schema.Boolean,
})
export type Seat = typeof Seat.Type

/** A string with furigana: `text` always, and `segs` with readings unless the viewer hid them. */
export const Furigana = Schema.Struct({
  text: Schema.String,
  segs: Schema.Array(Seg),
})
export type Furigana = typeof Furigana.Type

/** One word block of a story line. `index` is its place in the line. */
export const TileView = Schema.Struct({
  index: Schema.Int,
  segs: Schema.Array(Seg),
})
export type TileView = typeof TileView.Type

/** A grammar question as the stage shows it. */
export const ExerciseView = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['choice', 'write']),
  /** The sentence with its blank, or the sentence start to finish. */
  shown: Furigana,
  /** The blank filled with the right option, or the model answer. */
  done: Furigana,
  options: Schema.Array(Furigana),
  answer: Schema.Int,
  explanation: Schema.String,
  task: Schema.String,
  english: Schema.String,
  /** The vocabulary level it was written for. */
  level: GrammarTab,
})
export type ExerciseView = typeof ExerciseView.Type

export const TurnStatus = Schema.Literals(['pending', 'ready', 'failed'])
export type TurnStatus = typeof TurnStatus.Type

export const TurnView = Schema.Struct({
  index: Schema.Int,
  /** The seat that plays this turn. */
  player: Schema.Int,
  /** The viewer plays this turn. */
  mine: Schema.Boolean,
  status: TurnStatus,
  /** The narrative beat before the sentence is put in order. */
  beat: Schema.String,
  mood: Schema.String,
})
export type TurnView = typeof TurnView.Type

export const TurnLogView = Schema.Struct({
  turn: Schema.Int,
  player: Schema.Int,
  correct: Schema.Boolean,
  auto: Schema.Boolean,
  skipped: Schema.Boolean,
})
export type TurnLogView = typeof TurnLogView.Type

export const ScoreView = Schema.Struct({
  player: Schema.Int,
  correct: Schema.Int,
  answered: Schema.Int,
  auto: Schema.Int,
})
export type ScoreView = typeof ScoreView.Type

export const StoryBriefingView = Schema.Struct({
  character: Character,
  briefing: Briefing,
  /** Each other player's character and goal, shown as "Your team". Empty for a solo game. */
  team: Schema.Array(
    Schema.Struct({
      player: Schema.Int,
      name: Schema.String,
      emoji: Schema.String,
      goal: Schema.String,
    }),
  ),
})
export type StoryBriefingView = typeof StoryBriefingView.Type

/** A line of the story, for the history strip and the wrap-up. */
export const StoryLineView = Schema.Struct({
  index: Schema.Int,
  player: Schema.Int,
  status: TurnStatus,
  /** The speaker's character emoji and name. */
  emoji: Schema.String,
  name: Schema.String,
  /** The line's word blocks, with furigana unless the viewer hid it. */
  tiles: Schema.Array(TileView),
  english: Schema.String,
  /** The quiz was answered wrong on this turn. */
  missed: Schema.Boolean,
})
export type StoryLineView = typeof StoryLineView.Type

/** The story turn in play: its stage, its answer, and the judge's verdict when one ran. */
export const StoryTurnState = Schema.Struct({
  step: Schema.Literals(['scene', 'reorder', 'reading', 'hearing', 'heard', 'quiz', 'result']),
  /** The line, once written: its word blocks with furigana unless hidden. */
  tiles: Schema.Array(TileView),
  /** The chunk indexes in shuffled order, during `reorder`. */
  bank: Schema.Array(TileView),
  /** The chunk indexes the player placed, in order. */
  placed: Schema.Array(Schema.Int),
  /** The placed chunk indexes the last check marked wrong. */
  wrong: Schema.Array(Schema.Int),
  /** The option the player picked, or -1. */
  pick: Schema.Int,
  /** The turn is played for an absent player. */
  auto: Schema.Boolean,
  /** The quiz question, once the line is written. */
  question: Schema.optionalKey(Schema.String),
  questionOptions: Schema.Array(Schema.String),
  answer: Schema.Int,
  explanation: Schema.String,
  /** The judge's verdict on the reading aloud. */
  pron: Schema.optionalKey(Pron),
})
export type StoryTurnState = typeof StoryTurnState.Type

/** A grammar turn in play. */
export const GrammarTurnView = Schema.Struct({
  /** The grammar point the game practises. */
  point: GrammarPoint,
  /** The question, once the host returned it. */
  exercise: Schema.optionalKey(ExerciseView),
  /** The sentence the player typed. */
  text: Schema.String,
  /** The judge's verdict on the typed answer. */
  verdict: Schema.optionalKey(Schema.Struct({ ...Verdict.fields, auto: Schema.Boolean })),
  /** Whether the question was reported. */
  reported: Schema.Boolean,
})
export type GrammarTurnView = typeof GrammarTurnView.Type

/** The story game as one viewer sees it. */
export const StoryView = Schema.Struct({
  phase: Schema.Literals(['lobby', 'generating', 'briefing', 'playing', 'finished']),
  mode: Mode,
  /** A message for everyone: why the last game ended, or why the vote cannot start it. */
  error: Schema.String,
  solo: Schema.Boolean,
  readCheck: ReadCheck,
  /** The grammar point the host chose, in the lobby and the briefing. */
  point: Schema.NullOr(GrammarPoint),
  seats: Schema.Array(Seat),
  /** The viewer has a seat. */
  seated: Schema.Boolean,
  /** The viewer is the host: the first online player. */
  host: Schema.Boolean,
  /** The viewer can use the host's controls: they are the host or the admin. */
  moderator: Schema.Boolean,
  /** The first online player's name, when the viewer is not the host. */
  hostName: Schema.String,
  /** Why the viewer's last join was refused, such as a running reading or a full room. */
  joinError: Schema.String,
  /** The viewer's level step, 0 to 14, for the level slider. */
  level: Schema.Int,
  /** The level tab open in the viewer's grammar picker. */
  tab: GrammarTab,
  /** The viewer's briefing step, 0 to 2. */
  briefStep: Schema.Int,
  /** Whether the viewer's grammar picker is open. */
  pickerOpen: Schema.Boolean,
  /** Story and grammar games started in the last hour. */
  gamesThisHour: Schema.Int,
  /** The story title, once the plan is written. */
  title: Furigana,
  /** The viewer's briefing, when they have a seat. */
  briefing: Schema.optionalKey(StoryBriefingView),
  /** The turn in play, when the game is playing. */
  turn: Schema.optionalKey(TurnView),
  /** The story stage's state, when a story turn is in play. */
  turnState: Schema.optionalKey(StoryTurnState),
  /** The grammar stage's state, when a grammar turn is in play. */
  grammar: Schema.optionalKey(GrammarTurnView),
  /** The progress bar percent, during a game. */
  progress: Schema.Int,
  /** The lines: status, speaker, word blocks. Each line is written, so the wrap-up can show them all. */
  lines: Schema.Array(StoryLineView),
  /** Every player's words to know, for the wrap-up. */
  vocab: Schema.Array(
    Schema.Struct({
      player: Schema.Int,
      name: Schema.String,
      emoji: Schema.String,
      words: Schema.Array(Word),
    }),
  ),
  scores: Schema.Array(ScoreView),
  log: Schema.Array(TurnLogView),
})
export type StoryView = typeof StoryView.Type

export const ReadWordView = Schema.Struct({
  /** `sentence * 1000 + word`, the id `read.tap` names. */
  id: Schema.Int,
  /** Furigana for the word, when it has kanji and the viewer's setting shows it. */
  furigana: Schema.optionalKey(Schema.Array(Seg)),
  text: Schema.String,
  gloss: Schema.String,
  level: Schema.String,
  /** Marked stuck on the current sentence. */
  stuck: Schema.Boolean,
  /** Someone looked the word up. */
  lookedUp: Schema.Boolean,
  /** The viewer has the word's meaning open. */
  peek: Schema.Boolean,
  /** The word can be tapped: it has a reading or a meaning. */
  lookable: Schema.Boolean,
})
export type ReadWordView = typeof ReadWordView.Type

export const ReadSentenceView = Schema.Struct({
  index: Schema.Int,
  /** Who reads this sentence, or empty when nobody has its turn. */
  reader: Schema.String,
  /** The sentence as pasted, shown until it is annotated. */
  text: Schema.String,
  annotated: Schema.Boolean,
  words: Schema.Array(ReadWordView),
  /** The sentence's grammar points, or none when the viewer turned grammar off. */
  grammar: Schema.Array(
    Schema.Struct({
      pattern: Schema.String,
      level: Schema.String,
      meaning: Schema.String,
      note: Schema.String,
      /** 0 to 2, the class colour. */
      group: Schema.Int,
    }),
  ),
  /** The sentence's English, when the viewer turned it on. */
  en: Schema.String,
  current: Schema.Boolean,
  past: Schema.Boolean,
})
export type ReadSentenceView = typeof ReadSentenceView.Type

export const ReadView = Schema.Struct({
  phase: Schema.Literals(['lobby', 'annotating', 'reading', 'finished']),
  error: Schema.String,
  seats: Schema.Array(Seat),
  seated: Schema.Boolean,
  host: Schema.Boolean,
  /** The viewer can use the host's controls: they are the host or the admin. */
  moderator: Schema.Boolean,
  hostName: Schema.String,
  /** The sentence being read. */
  current: Schema.Int,
  /** Who reads the current sentence, when it is ready. */
  reader: Schema.String,
  /** The reader of the sentence being read, when it is the viewer's turn. */
  myTurn: Schema.Boolean,
  sentences: Schema.Array(ReadSentenceView),
  /** The viewer's help settings. */
  furi: FuriSetting,
  grammar: Schema.Boolean,
  en: Schema.Boolean,
  /** The viewer's JLPT level, such as `N5`, that `above` means. */
  myLevel: GrammarTab,
  /** The words the group looked up, most looked up first. */
  lookedUp: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      segs: Schema.Array(Seg),
      text: Schema.String,
      reading: Schema.String,
      gloss: Schema.String,
      level: Schema.String,
      count: Schema.Int,
    }),
  ),
  /** Every grammar point of the text, once each, in reading order. */
  grammarAll: Schema.Array(
    Schema.Struct({
      pattern: Schema.String,
      level: Schema.String,
      meaning: Schema.String,
      group: Schema.Int,
    }),
  ),
  recap: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      read: Schema.Int,
      lookedUp: Schema.Int,
      stuck: Schema.Int,
    }),
  ),
})
export type ReadView = typeof ReadView.Type

/** Someone with a Room page open. */
export const PresentView = Schema.Struct({
  name: Schema.String,
  /** The profile level label, or empty. */
  level: Schema.String,
  you: Schema.Boolean,
})
export type PresentView = typeof PresentView.Type

/** What is happening at the table: one activity at a time. */
export const TableActivity = Schema.Literals(['idle', 'story', 'grammar', 'reading'])
export type TableActivity = typeof TableActivity.Type

/** The viewer's own switches. */
export const Switches = Schema.Struct({
  furiHidden: Schema.Boolean,
  open: Schema.Struct({
    log: Schema.Boolean,
    en: Schema.Boolean,
    tr: Schema.Boolean,
    pick: Schema.Boolean,
  }),
})
export type Switches = typeof Switches.Type

/**
 * The state one viewer sees. The table builds it for each viewer from that
 * viewer's identity: it carries no other viewer's switches, token, or profile.
 */
export const TableView = Schema.Struct({
  /** The viewer as the table knows them: `you` in the screens. */
  viewer: Schema.Struct({ name: Schema.String, admin: Schema.Boolean, level: Schema.String }),
  activity: TableActivity,
  /** Nobody is at the table: no game, no reading, no other page open. */
  idle: Schema.Boolean,
  /** Who has a Room page open, in a stable order. */
  present: Schema.Array(PresentView),
  story: StoryView,
  read: ReadView,
  switches: Switches,
})
export type TableView = typeof TableView.Type

/**
 * A message on the Room socket. The client sends `Intent`; the table sends
 * `View` to each viewer with their own view, and `Notice` for a message that
 * concerns only them, such as a refused intent.
 */
export const ClientMessage = Schema.TaggedStruct('Intent', { intent: TableIntent })
export type ClientMessage = typeof ClientMessage.Type

export const ServerMessage = Schema.Union([
  Schema.TaggedStruct('View', { view: TableView }),
  Schema.TaggedStruct('Notice', { message: Schema.String }),
])
export type ServerMessage = typeof ServerMessage.Type

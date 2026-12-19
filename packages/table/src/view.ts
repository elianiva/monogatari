import type {
  Exercise,
  GrammarPoint,
  LineData,
  ReadingSentence,
  Seg,
} from '@monogatari/rpc/content'
import { identityOf } from '@monogatari/rpc/table'
import type { Viewer } from '@monogatari/rpc/table'
import type {
  ExerciseView,
  Furigana,
  GrammarTurnView,
  PresentView,
  ReadSentenceView,
  ReadView,
  ReadWordView,
  ScoreView,
  Seat,
  StoryBriefingView,
  StoryLineView,
  StoryTurnState,
  StoryView,
  TableActivity,
  TableView,
  TileView,
  TurnView,
} from '@monogatari/rpc/table'
import { fillBlank } from './grammar.ts'
import { JLPT, levelIndexFromSlot, parseNotation, segsText, splitLevel } from './model.ts'
import { wordHasKanji, wordId, wordReading, wordSent, wordText } from './reading.ts'
import type { ReadPrefs, Step, TableState } from './state.ts'

/**
 * Builds the state one viewer sees. Every field is computed from the table
 * state and the viewer's identity: nothing another viewer chose (their help
 * settings, their peek, their open boxes, their token) is copied into it.
 */

const furiSegs = (text: string, hideFuri: boolean): Array<Seg> => {
  const segs = parseNotation(text)
  return hideFuri ? segs.map((s) => ({ text: s.text })) : segs
}

const furigana = (text: string, hideFuri: boolean): Furigana => ({
  text: segsText(parseNotation(text)),
  segs: furiSegs(text, hideFuri),
})

const tiles = (chunks: ReadonlyArray<ReadonlyArray<Seg>>, hideFuri: boolean): Array<TileView> =>
  chunks.map((segs, index) => ({
    index,
    segs: hideFuri ? segs.map((s) => ({ text: s.text })) : [...segs],
  }))

const GAME_MOOD = 'calm'

const TURN_STEP: Record<Step, StoryTurnState['step']> = {
  scene: 'scene',
  reorder: 'reorder',
  reading: 'reading',
  hearing: 'hearing',
  heard: 'heard',
  quiz: 'quiz',
  write: 'result',
  judging: 'result',
  result: 'result',
}

/** The story step the viewer's screen shows. A write turn is a grammar step with its own panel. */
const shownStep = (step: Step): StoryTurnState['step'] => TURN_STEP[step]

const scoreOf = (state: TableState, player: number): ScoreView => {
  let correct = 0
  let answered = 0
  let auto = 0
  for (const l of state.story.log) {
    if (l.player !== player) continue
    if (l.auto) auto++
    else if (!l.skipped) {
      answered++
      if (l.correct) correct++
    }
  }
  return { player, correct, answered, auto }
}

const turnMissed = (state: TableState, turn: number): boolean =>
  state.story.log.some((l) => l.turn === turn && !l.auto && !l.skipped && !l.correct)

const exerciseView = (ex: Exercise, hideFuri: boolean): ExerciseView => {
  if (ex._tag === 'Choice') {
    return {
      id: ex.id,
      kind: 'choice',
      shown: furigana(ex.sentence, hideFuri),
      done: furigana(fillBlank(ex.sentence, ex.options[ex.answer] ?? ''), hideFuri),
      options: ex.options.map((o) => furigana(o, hideFuri)),
      answer: ex.answer,
      explanation: ex.explanation,
      task: '',
      english: ex.english,
      level: levelTab(ex.level),
    }
  }
  return {
    id: ex.id,
    kind: 'write',
    shown: furigana(`${ex.stem}…`, hideFuri),
    done: furigana(ex.model, hideFuri),
    options: [],
    answer: -1,
    explanation: '',
    task: ex.task,
    english: ex.english,
    level: levelTab(ex.level),
  }
}

const levelTab = (level: string): 'N5' | 'N4' | 'N3' | 'N2' | 'N1' => {
  const bare = JLPT.find((l) => level === l || level.endsWith(` ${l}`))
  return bare ?? 'N5'
}

/** The grammar point as the picker's tab shows it. */
const pointTab = (
  state: TableState,
  seat: ReturnType<typeof seatOf>,
): 'N5' | 'N4' | 'N3' | 'N2' | 'N1' => {
  const gTab = seat?.gTab ?? ''
  if (gTab !== '') return levelTab(gTab)
  if (state.story.point !== undefined) return state.story.point.level
  return 'N5'
}

const seatOf = (state: TableState, token: string) =>
  state.story.players.find((p) => p.token === token && !p.left)

/** The first online story player, the host. */
const storyHost = (state: TableState) =>
  state.story.players.find((p) => !p.left && onlineOf(state, p.token))

const readHost = (state: TableState) =>
  state.read.readers.find((r) => !r.left && onlineOf(state, r.token))

/** Who reads sentence i: readers take turns, and those who left are skipped. */
const readerOf = (state: TableState, i: number) => {
  const seated = state.read.readers.filter((r) => !r.left)
  if (seated.length === 0) return undefined
  return seated[i % seated.length]
}

export const onlineOf = (state: TableState, token: string): boolean =>
  (state.viewers.find((v) => v.token === token)?.sockets ?? 0) > 0

export const viewFor = (state: TableState, viewer: Viewer): TableView => {
  const id = identityOf(viewer)
  const token = id.token
  const me = state.viewers.find((v) => v.token === token)
  const hidden = me?.hideFuri ?? false
  const switches = {
    furiHidden: hidden,
    open: me?.open ?? { log: false, en: false, tr: false, pick: false },
  }

  // Who has a page open, in seat order, so the table shows everyone with the Room open.
  const present: Array<PresentView> = []
  const seen = new Set<string>()
  for (const seat of state.story.players) {
    if (!seat.left && onlineOf(state, seat.token) && !seen.has(seat.token)) {
      seen.add(seat.token)
      const v = state.viewers.find((x) => x.token === seat.token)
      present.push({ name: seat.name, level: v?.profileLevel ?? '', you: seat.token === token })
    }
  }
  for (const v of state.viewers) {
    if (v.sockets > 0 && !seen.has(v.token)) {
      seen.add(v.token)
      present.push({ name: theName(v), level: v.profileLevel, you: v.token === token })
    }
  }

  const story = storyView(state, id.token, hidden, switches.open.pick)
  const read = readView(state, id.token, hidden)

  const activity: TableActivity =
    state.story.phase !== 'lobby'
      ? state.story.mode === 'grammar'
        ? 'grammar'
        : 'story'
      : state.read.phase !== 'lobby'
        ? 'reading'
        : 'idle'
  // Nobody is at the table: nothing under way and nobody else has a page open.
  const idle = activity === 'idle' && present.every((p) => p.you)
  return {
    viewer: { name: id.admin ? 'Admin' : id.name, admin: id.admin, level: id.level },
    activity,
    idle,
    present,
    story,
    read,
    switches,
  }
}

/** The name a viewer shows at the table, or `?` when none is known. */
const theName = (v: TableState['viewers'][number]): string => (v.name === '' ? '?' : v.name)

const storyView = (
  state: TableState,
  token: string,
  hideFuri: boolean,
  pickerOpen: boolean,
): StoryView => {
  const st = state.story
  const host = storyHost(state)
  const seat = seatOf(state, token)
  const seated = seat !== undefined
  const iAmHost = host !== undefined && host.token === token && seated
  const playerIndex = seated ? st.players.findIndex((p) => p.token === token) : -1

  const seats: Array<Seat> = st.players.map((p) => ({
    id: p.id,
    name: p.name,
    step: levelIndexFromSlot(p.level, p.pos),
    pos: p.pos,
    level: p.level,
    ready: p.ready,
    online: !p.left && onlineOf(state, p.token),
    host: host !== undefined && host.token === p.token && !p.left,
    you: p.token === token,
    canKick: iAmHost && st.phase === 'lobby' && p.token !== token && !p.left,
  }))

  const cur = st.phase === 'playing' ? st.turns[st.turn] : undefined
  const turn: TurnView | undefined =
    st.phase === 'playing'
      ? {
          index: st.turn,
          player: cur?.plan.player ?? 0,
          mine: cur !== undefined && playerIndex === cur.plan.player,
          status: cur?.status ?? 'pending',
          beat: cur?.plan.beat ?? '',
          mood: cur?.plan.mood ?? GAME_MOOD,
        }
      : undefined

  const turnState =
    st.phase === 'playing' && cur !== undefined && st.mode === 'story'
      ? storyTurnState(st, cur, hideFuri)
      : undefined
  const grammar =
    st.phase === 'playing' && st.mode === 'grammar' && cur !== undefined && st.point !== undefined
      ? grammarTurn(st, cur, hideFuri)
      : undefined

  const lines: Array<StoryLineView> = st.turns
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.status === 'ready' && (t.data !== undefined || t.exercise !== undefined))
    .map(({ t, i }) => {
      const character = st.plan?.characters[t.plan.player]
      const speaker = st.players[t.plan.player]
      const ex = t.exercise
      const data = t.data
      return {
        index: i,
        player: t.plan.player,
        status: t.status,
        emoji: character?.emoji ?? '🙂',
        name: speaker?.name ?? '',
        tiles:
          data !== undefined
            ? tiles(data.chunks, hideFuri)
            : ex !== undefined
              ? (ex._tag === 'Choice'
                  ? [fillBlank(ex.sentence, ex.options[ex.answer] ?? '')]
                  : [ex.model]
                ).map((text, k) => ({
                  index: k,
                  segs: furiSegs(text, hideFuri),
                }))
              : [],
        english: data?.english ?? ex?.english ?? '',
        missed: turnMissed(state, i),
      }
    })

  const plan = st.plan
  const briefingIndex = playerIndex >= 0 ? playerIndex : -1
  const brief = plan?.briefings[briefingIndex]
  const char = plan?.characters[briefingIndex]
  const briefing: StoryBriefingView | undefined =
    st.phase === 'briefing' &&
    st.mode === 'story' &&
    brief !== undefined &&
    char !== undefined &&
    plan !== undefined
      ? {
          character: char,
          briefing: brief,
          team:
            st.players.length > 1
              ? plan.briefings
                  .map((b, k) => ({ b, k }))
                  .filter(({ k }) => k !== briefingIndex)
                  .map(({ b, k }) => ({
                    player: k,
                    name: st.players[k]?.name ?? '',
                    emoji: plan.characters[k]?.emoji ?? '🙂',
                    goal: b.goal,
                  }))
              : [],
        }
      : undefined

  const vocab =
    st.mode === 'story' && plan !== undefined
      ? plan.briefings.map((b, k) => ({
          player: k,
          name: st.players[k]?.name ?? '',
          emoji: plan.characters[k]?.emoji ?? '🙂',
          words: b.words,
        }))
      : []

  const viewer = state.viewers.find((v) => v.token === token)
  const myStep = seat?.step ?? 0
  return {
    phase: st.phase,
    mode: st.mode,
    error: st.error,
    solo: st.solo,
    readCheck: st.readCheck,
    point: st.point ?? null,
    seats,
    seated,
    host: iAmHost,
    hostName: host !== undefined && host.token !== token ? host.name : '',
    joinError: viewer?.joinError ?? '',
    level: viewer?.pref ?? (seat !== undefined ? levelIndexFromSlot(seat.level, seat.pos) : 1),
    tab: pointTab(state, seat),
    briefStep: myStep,
    pickerOpen: pickerOpen && iAmHost,
    gamesThisHour: st.starts.length,
    title: plan !== undefined ? furigana(plan.scenario.title, hideFuri) : { text: '', segs: [] },
    ...(briefing !== undefined ? { briefing } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(turnState !== undefined ? { turnState } : {}),
    ...(grammar !== undefined ? { grammar } : {}),
    progress: st.phase === 'playing' ? progressPct(st) : 0,
    lines,
    vocab,
    scores: st.players.map((_, i) => scoreOf(state, i)),
    log: st.log.map((l) => ({
      turn: l.turn,
      player: l.player,
      correct: l.correct,
      auto: l.auto,
      skipped: l.skipped,
    })),
  }
}

type State = TableState['story']
type Turn = State['turns'][number]

const storyTurnState = (st: State, cur: Turn, hideFuri: boolean): StoryTurnState => {
  const data: LineData | undefined = cur.data
  const step = stateStep(st)
  const chunkTiles = data !== undefined ? tiles(data.chunks, hideFuri) : []
  return {
    step: shownStep(step),
    tiles: chunkTiles,
    bank: st.bank.flatMap((c) => {
      const tile = chunkTiles[c]
      return tile === undefined ? [] : [tile]
    }),
    placed: [...st.placed],
    wrong: [...st.wrong],
    pick: st.pick,
    auto: st.auto,
    ...(data !== undefined ? { question: data.quiz.question } : {}),
    questionOptions: data?.quiz.options.map((o) => segsText(parseNotation(o))) ?? [],
    answer: data?.quiz.answer ?? -1,
    explanation: data?.quiz.explanation ?? '',
    ...(st.pron !== undefined ? { pron: st.pron } : {}),
  }
}

const stateStep = (st: State): Step => st.step

const grammarTurn = (st: State, cur: Turn, hideFuri: boolean): GrammarTurnView | undefined => {
  const point: GrammarPoint | undefined = st.point
  if (point === undefined) return undefined
  const ex = cur.exercise
  const reported = ex !== undefined && st.reports.includes(ex.id)
  return {
    point,
    ...(ex !== undefined ? { exercise: exerciseView(ex, hideFuri) } : {}),
    text: st.text,
    ...(st.verdict !== undefined ? { verdict: { ...st.verdict, auto: st.auto } } : {}),
    reported,
  }
}

const progressPct = (st: State): number => {
  const steps: Record<Step, number> =
    st.readCheck === 'after' && st.mode === 'story'
      ? {
          scene: 0,
          reorder: 20,
          quiz: 40,
          result: 55,
          reading: 70,
          hearing: 80,
          heard: 90,
          write: 30,
          judging: 70,
        }
      : {
          scene: 0,
          reorder: 20,
          reading: 55,
          hearing: 60,
          heard: 65,
          quiz: 70,
          write: 30,
          judging: 70,
          result: 95,
        }
  const frac = steps[st.step]
  if (st.turns.length === 0) return 0
  return Math.floor((st.turn * 100 + frac) / st.turns.length)
}

const readView = (state: TableState, token: string, hideFuri: boolean): ReadView => {
  const rd = state.read
  const host = readHost(state)
  const seat = rd.readers.find((r) => r.token === token && !r.left)
  const seated = seat !== undefined
  const prefs: ReadPrefs = rd.prefs.find((p) => p.token === token)?.prefs ?? {
    furi: 'all',
    grammar: true,
    en: false,
    peek: -1,
  }
  const myStep = seat?.level ?? -1
  const myLevel = myStep >= 0 ? splitLevel(myStep).level : 'N5'
  const cur = rd.current < rd.sentences.length ? rd.sentences[rd.current] : undefined
  const curReader =
    rd.phase === 'reading' && cur?.annotation !== undefined
      ? readerOf(state, rd.current)
      : undefined

  const seats: Array<Seat> = rd.readers
    .filter((r) => !r.left)
    .map((r) => ({
      id: r.token === token ? 'you' : `r${r.token}`,
      name: r.name,
      step: r.level,
      pos: splitLevel(r.level).pos,
      level: splitLevel(r.level).level,
      ready: false,
      online: onlineOf(state, r.token),
      host: host !== undefined && host.token === r.token,
      you: r.token === token,
      canKick: false,
    }))

  const sentences: Array<ReadSentenceView> = rd.sentences.map((s, i) => {
    const reader = readerOf(state, i)
    const annotation: ReadingSentence | undefined = s.annotation
    if (annotation === undefined) {
      return {
        index: i,
        reader: rd.phase === 'reading' ? (reader?.name ?? '') : '',
        text: s.raw,
        annotated: false,
        words: [],
        grammar: [],
        en: '',
        current: i === rd.current,
        past: i < rd.current,
      }
    }
    const words: Array<ReadWordView> = annotation.words.map((w, j) => {
      const id = wordId(i, j)
      const show = wordHasKanji(w) && showFuriFor(w.level, prefs.furi, myLevel)
      return {
        id,
        ...(show ? { furigana: [...w.segs] } : {}),
        text: wordText(w),
        gloss: w.gloss,
        level: w.level,
        stuck: hasLook(rd.stuck, id),
        lookedUp: rd.looks.some(lookedUpBy(id)),
        peek: prefs.peek === id,
        lookable: wordHasKanji(w) || w.gloss !== '',
      }
    })
    return {
      index: i,
      reader: rd.phase === 'reading' ? (reader?.name ?? '') : '',
      text: s.raw,
      annotated: true,
      words,
      grammar: prefs.grammar
        ? annotation.grammar.map((g, k) => ({
            pattern: g.pattern,
            level: g.level,
            meaning: g.meaning,
            note: g.note,
            group: k % 3,
          }))
        : [],
      en: prefs.en ? annotation.en : '',
      current: i === rd.current,
      past: i < rd.current,
    }
  })

  const lookedUp = stateLooked(state).map((look) => {
    const sent = rd.sentences[wordSent(look.word)]
    const w = sent?.annotation?.words[look.word % 1000]
    return {
      id: look.word,
      segs:
        w !== undefined && !hideFuri ? [...w.segs] : (w?.segs ?? []).map((s) => ({ text: s.text })),
      text: w !== undefined ? wordText(w) : '',
      reading: w !== undefined ? wordReading(w) : '',
      gloss: w?.gloss ?? '',
      level: w?.level ?? '',
      count: look.tokens.length,
    }
  })

  const grammarAll = grammarAllOf(rd)

  return {
    phase: rd.phase,
    error: rd.error,
    seats,
    seated,
    host: host !== undefined && host.token === token,
    hostName: host !== undefined && host.token !== token ? host.name : '',
    current: rd.current,
    reader: curReader?.name ?? '',
    myTurn: curReader !== undefined && curReader.token === token,
    sentences,
    furi: prefs.furi,
    grammar: prefs.grammar,
    en: prefs.en,
    myLevel,
    lookedUp,
    grammarAll,
    recap: rd.readers.map((r) => ({
      name: r.name,
      read: r.read,
      lookedUp: rd.looks.filter((l) => l.tokens.includes(r.token)).length,
      stuck: r.stuck,
    })),
  }
}

/** The looked-up words, most looked up first, then by id. */
const stateLooked = (state: TableState): Array<{ word: number; tokens: ReadonlyArray<string> }> => {
  const rd = state.read
  return rd.looks
    .filter((l) => rd.sentences[wordSent(l.word)]?.annotation !== undefined)
    .sort((a, b) => b.tokens.length - a.tokens.length || a.word - b.word)
}

const hasLook = (stuck: TableState['read']['stuck'], id: number): boolean =>
  stuck.some((x) => x.word === id)
const lookedUpBy =
  (id: number) =>
  (l: TableState['read']['looks'][number]): boolean =>
    l.word === id && l.tokens.length > 0

const grammarAllOf = (rd: TableState['read']): Array<ReadView['grammarAll'][number]> => {
  const seen = new Set<string>()
  const out: Array<ReadView['grammarAll'][number]> = []
  for (const s of rd.sentences) {
    const a = s.annotation
    if (a === undefined) continue
    for (const g of a.grammar) {
      if (seen.has(g.pattern)) continue
      seen.add(g.pattern)
      out.push({ pattern: g.pattern, level: g.level, meaning: g.meaning, group: out.length % 3 })
    }
  }
  return out
}

const showFuriFor = (
  level: string,
  furi: ReadPrefs['furi'],
  myLevel: 'N5' | 'N4' | 'N3' | 'N2' | 'N1',
): boolean => {
  if (furi === 'off') return false
  if (furi === 'above') {
    const order = (l: string): number => JLPT.findIndex((x) => x === l)
    return level === '' || order(level) > order(myLevel)
  }
  return true
}

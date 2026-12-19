import type { Character, Exercise, GrammarPoint, Plan, Quiz } from '@monogatari/rpc/content'
import { type TemplateData, renderTemplate, type TemplateError } from './template.ts'
import {
  ANNOTATE_TXT,
  DRILL_GRADE_TXT,
  DRILL_PROMPT_TXT,
  GRAMMAR_CHECK_TXT,
  GRAMMAR_CHOICE_TXT,
  GRAMMAR_JUDGE_TXT,
  GRAMMAR_WRITE_TXT,
  HEAR_TXT,
  JUDGE_TXT,
  LINE_TXT,
  PLAN_TXT,
  SCRIPT_TXT,
} from './prompt-text.ts'

/** One player's level and label, as the prompts show it. */
export type PromptPlayer = {
  readonly index: number
  readonly name: string
  readonly level: string
  readonly pos: 'lower' | 'middle' | 'upper'
  readonly levelDesc: string
}

/** A finished line of the story, shown to the model so the next line follows it. */
export type TLine = { readonly name: string; readonly jp: string; readonly en: string }

const renderPrompt = (source: string, data: TemplateData, name: string): string | TemplateError =>
  renderTemplate(source, data, name)

export const planPrompt = (
  players: ReadonlyArray<PromptPlayer>,
  nLines: number,
): string | TemplateError =>
  renderPrompt(
    PLAN_TXT,
    { Players: players, NLines: nLines, Solo: players.length === 1 },
    'plan.txt',
  )

export type ScriptLine = {
  index: number
  minChunks: number
  maxChunks: number
  name: string
  level: string
  pos: string
  levelDesc: string
  beat: string
  gram: string
}

export const scriptPrompt = (
  plan: Plan,
  lines: ReadonlyArray<ScriptLine>,
  solo: boolean,
): string | TemplateError =>
  renderPrompt(
    SCRIPT_TXT,
    {
      Title: plan.scenario.title,
      Setting: plan.scenario.setting,
      Premise: plan.scenario.premise,
      Characters: plan.characters,
      Lines: lines,
      N: lines.length,
      Solo: solo,
    },
    'script.txt',
  )

export const linePrompt = (
  plan: Plan,
  p: {
    i: number
    history: ReadonlyArray<TLine>
    prev: string
    beat: string
    next: string
    speaker: Character
    level: string
    pos: string
    levelDesc: string
    grammar: string
    minChunks: number
    maxChunks: number
    solo: boolean
  },
): string | TemplateError =>
  renderPrompt(
    LINE_TXT,
    {
      Title: plan.scenario.title,
      Setting: plan.scenario.setting,
      Solo: p.solo,
      Characters: plan.characters,
      // The template reads .Name, .JP, and .EN, as Go's TLine fields are named.
      History: p.history.map((h) => ({ Name: h.name, JP: h.jp, EN: h.en })),
      Prev: p.prev,
      Beat: p.beat,
      Next: p.next,
      Speaker: p.speaker,
      Level: p.level,
      Pos: p.pos,
      LevelDesc: p.levelDesc,
      Grammar: p.grammar,
      MinChunks: p.minChunks,
      MaxChunks: p.maxChunks,
    },
    'line.txt',
  )

export const judgePrompt = (p: {
  level: string
  sentence: string
  english: string
  orders: ReadonlyArray<string>
  quiz: Quiz
  solo: boolean
}): string | TemplateError =>
  renderPrompt(
    JUDGE_TXT,
    {
      Level: p.level,
      Sentence: p.sentence,
      English: p.english,
      Orders: p.orders,
      Quiz: p.quiz,
      Solo: p.solo,
    },
    'judge.txt',
  )

export const annotatePrompt = (
  sentences: ReadonlyArray<string>,
  level: string,
): string | TemplateError =>
  renderPrompt(ANNOTATE_TXT, { Sentences: sentences, Level: level }, 'annotate.txt')

export const hearPrompt = (p: {
  level: string
  pos: string
  sentence: string
  kana: string
  english: string
}): string | TemplateError =>
  renderPrompt(
    HEAR_TXT,
    { Level: p.level, Pos: p.pos, Sentence: p.sentence, Kana: p.kana, English: p.english },
    'hear.txt',
  )

export const grammarChoicePrompt = (p: {
  g: GrammarPoint
  n: number
  existing: ReadonlyArray<string>
  vocab: string
  vocabLevel: string
}): string | TemplateError =>
  renderPrompt(
    GRAMMAR_CHOICE_TXT,
    { G: p.g, N: p.n, Existing: p.existing, Vocab: p.vocab, VocabLevel: p.vocabLevel },
    'grammar_choice.txt',
  )

export const grammarWritePrompt = (p: {
  g: GrammarPoint
  n: number
  existing: ReadonlyArray<string>
  vocab: string
  vocabLevel: string
}): string | TemplateError =>
  renderPrompt(
    GRAMMAR_WRITE_TXT,
    { G: p.g, N: p.n, Existing: p.existing, Vocab: p.vocab, VocabLevel: p.vocabLevel },
    'grammar_write.txt',
  )

export const grammarCheckPrompt = (g: GrammarPoint, e: Exercise): string | TemplateError =>
  renderPrompt(GRAMMAR_CHECK_TXT, { G: g, E: e }, 'grammar_check.txt')

export const grammarJudgePrompt = (
  g: GrammarPoint,
  e: Exercise,
  answer: string,
  level: string,
): string | TemplateError =>
  renderPrompt(GRAMMAR_JUDGE_TXT, { G: g, E: e, Answer: answer, Level: level }, 'grammar_judge.txt')

export const drillPromptPrompt = (p: {
  kind: string
  level: string
  pos: string
  desc: string
  n: number
}): string | TemplateError =>
  renderPrompt(
    DRILL_PROMPT_TXT,
    { Kind: p.kind, Level: p.level, Pos: p.pos, Desc: p.desc, N: p.n },
    'drill_prompt.txt',
  )

export type DrillGradeClip = {
  readonly n: number
  readonly item: { readonly prompt: string; readonly hint: string }
  readonly secs: number
  readonly spoke: string
  readonly round: number
  readonly repetition: boolean
}

export const drillGradePrompt = (p: {
  kind: string
  name: string
  rule: string
  level: string
  pos: string
  desc: string
  clips: ReadonlyArray<DrillGradeClip>
}): string | TemplateError =>
  renderPrompt(
    DRILL_GRADE_TXT,
    {
      Kind: p.kind,
      Name: p.name,
      Rule: p.rule,
      Level: p.level,
      Pos: p.pos,
      Desc: p.desc,
      Clips: p.clips,
    },
    'drill_grade.txt',
  )

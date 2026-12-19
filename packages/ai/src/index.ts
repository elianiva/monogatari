/**
 * Language-model and speech clients for stories, readings, and drills. Every
 * service reads the keys and settings passed on each call, and makes HTTP
 * calls through `effect/http` `HttpClient`, so tests provide a fake client.
 */

export {
  type Adapter,
  type AdapterName,
  type ChatMessage,
  CUSTOM_URL,
  customAdapterUrl,
  DEFAULT_PIN,
  DEFAULT_REASONING,
  defaultModel,
  firstModel,
  GEMINI_URL,
  type Keys,
  modelList,
  modelsFor,
  OPENCODE_GO_URL,
  OPENROUTER_URL,
  opencodeSession,
  type Pick,
  pickAdapter,
  requestBody,
  requestHeaders,
  requireAdapter,
  SUBQ_URL,
  splitModels,
  type WriterSettings,
} from './adapters.ts'
export {
  DRILL_CARDS,
  DRILL_KINDS,
  DRILL_LENGTHS,
  Drills,
  drillKind,
  drillPromptCount,
  drillSecs,
  PRESSURE_SECS,
  REPRO_CARDS,
  cardSecs,
  reproSecs,
  wavSecs,
  type DrillClip,
  type DrillRun,
} from './drill/drill.ts'
export {
  ApiError,
  ChatError,
  GeminiError,
  GenerateError,
  NoAudioError,
  NoProviderError,
  NoSpeechKeyError,
  SpeechError,
  TransportError,
  UnknownProviderError,
} from './errors.ts'
export {
  base64,
  GEMINI_API_BASE,
  Gemini,
  generateContentBody,
  HEAR_MODEL,
  judgePronunciation,
  kana,
  parseJSON,
  type GeminiPart,
  type ThinkingLevel,
} from './speech/gemini.ts'
export {
  BLANK,
  checkChoice,
  checkNotation,
  checkWrite,
  exKind,
  exerciseId,
  fillBlank,
  joinJa,
  poolID,
  type CheckedExercise,
} from './story/grammar.ts'
export { describe, LanguageModel } from './language-model.ts'
export {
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
  posLabel,
  sentence,
  splitLv,
  type CheckedLine,
  type CheckedPlan,
  type Pos,
} from './story/model.ts'
export { STORY_MODELS, storyModels, type StoryModel, type StoryProvider } from './models.ts'
export {
  kana as kanaOfLine,
  mockAnnotation,
  mockExercises,
  mockLine,
  mockPlan,
  type MockPlayer,
} from './story/mock.ts'
export { chunkText, hasHan, hasHiragana, isHan, isKana, parseNotation } from './story/notation.ts'
export {
  type DrillGradeClip,
  type PromptPlayer,
  type ScriptLine,
  type TLine,
} from './prompts/prompts.ts'
export {
  DEFAULT_FISH_VOICE,
  FISH_TTS_URL,
  fishBody,
  GEMINI_TTS_URL,
  geminiTtsBody,
  Speech,
  ssePcm,
  TTS_MODEL,
  TTS_SAMPLE_RATE,
  usesFish,
  voiceConfig,
  wavFile,
  type SpeechSettings,
} from './speech/speech.ts'
export { renderTemplate, TemplateError, type TemplateData } from './prompts/template.ts'
export {
  checkAnnotation,
  extractJSON,
  isOnline,
  Writer,
  type AnnotationDraft,
  type PlayerInfo,
  type ScriptEntry,
  type WriterFailure,
} from './story/writer.ts'

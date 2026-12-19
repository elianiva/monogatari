import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ApiError } from './errors.ts'
import { Authenticated } from './middleware.ts'
import { Viewer } from './viewer.ts'

/** The signed-in viewer, or `null` after sign-out. */
export const Session = Schema.Struct({
  viewer: Schema.NullOr(Viewer),
})
export type Session = typeof Session.Type

/** A student profile. `name` is unique without regard to case. */
export const Student = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  reading: Schema.String,
  level: Schema.String,
  goals: Schema.String,
})
export type Student = typeof Student.Type

export const StudentList = Schema.Array(Student)

/** A note to review: a word looked up or a mistake from practice. */
export const Note = Schema.Struct({
  id: Schema.Int,
  target: Schema.String,
  outcome: Schema.String,
  note: Schema.String,
  at: Schema.String,
})
export type Note = typeof Note.Type

/** The profile page: the student, their recent notes, and who may edit. */
export const Profile = Schema.Struct({
  student: Student,
  notes: Schema.Array(Note),
  canEdit: Schema.Boolean,
})
export type Profile = typeof Profile.Type

export const ProfileEdit = Schema.Struct({
  name: Schema.String,
  reading: Schema.String,
  level: Schema.String,
  goals: Schema.String,
})
export type ProfileEdit = typeof ProfileEdit.Type

/** The fields the profile form sends for one student. */
export const ProfileEditInput = Schema.Struct({
  id: Schema.Int,
  edit: ProfileEdit,
})
export type ProfileEditInput = typeof ProfileEditInput.Type

/**
 * The speech engines a room can use: Gemini Live with a Gemini TTS voice, or
 * Gemini Live with Fish Audio speech.
 */
export const SPEECH_ENGINES = ['gemini-tts', 'fish'] as const
export const SpeechEngine = Schema.Literals(SPEECH_ENGINES)
export type SpeechEngine = typeof SpeechEngine.Type

/** Fish Audio plans. An empty `fishModel` is S3 Pro. */
export const FISH_MODELS = ['s3-pro', 's3-pro-free'] as const
export const FishModel = Schema.Literals(FISH_MODELS)
export type FishModel = typeof FishModel.Type

/**
 * Settings the admin saves. A secret is never sent to the browser: the browser
 * learns only whether each secret is set (`*Set`).
 */
export const Settings = Schema.Struct({
  geminiKeySet: Schema.Boolean,
  fishKeySet: Schema.Boolean,
  speechEngine: SpeechEngine,
  geminiVoice: Schema.String,
  fishVoice: Schema.String,
  fishModel: FishModel,
  passphrase: Schema.String,
  openRouterKeySet: Schema.Boolean,
  openCodeKeySet: Schema.Boolean,
  subQKeySet: Schema.Boolean,
  proxyTokenSet: Schema.Boolean,
  proxyUrl: Schema.String,
  storyModel: Schema.String,
})
export type Settings = typeof Settings.Type

/** The settings form's input. A blank secret field keeps the saved secret. */
export const SettingsInput = Schema.Struct({
  geminiKey: Schema.String,
  fishKey: Schema.String,
  speechEngine: SpeechEngine,
  geminiVoice: Schema.String,
  fishVoice: Schema.String,
  fishModel: FishModel,
  passphrase: Schema.String,
  openRouterKey: Schema.String,
  openCodeKey: Schema.String,
  subQKey: Schema.String,
  proxyToken: Schema.String,
  proxyUrl: Schema.String,
  storyModel: Schema.String,
})
export type SettingsInput = typeof SettingsInput.Type

/** The RPCs any signed-in viewer can call. */
export class SessionRpc extends RpcGroup.make(
  Rpc.make('sessionGet', {
    success: Session,
    error: ApiError,
  }),
).middleware(Authenticated) {}

/** Profile and student RPCs. A student reaches only their own profile. */
export class ProfileRpc extends RpcGroup.make(
  Rpc.make('profileGet', {
    payload: { id: Schema.optionalKey(Schema.Int) },
    success: Profile,
    error: ApiError,
  }),
  Rpc.make('profileSave', {
    payload: ProfileEditInput,
    success: Profile,
    error: ApiError,
  }),
  Rpc.make('studentsList', {
    success: StudentList,
    error: ApiError,
  }),
  Rpc.make('studentsAdd', {
    payload: { name: Schema.String },
    success: Student,
    error: ApiError,
  }),
  Rpc.make('studentsDelete', {
    payload: { id: Schema.Int },
    success: Schema.Void,
    error: ApiError,
  }),
).middleware(Authenticated) {}

/** Settings RPCs. The admin only. */
export class SettingsRpc extends RpcGroup.make(
  Rpc.make('settingsGet', {
    success: Settings,
    error: ApiError,
  }),
  Rpc.make('settingsSave', {
    payload: SettingsInput,
    success: Settings,
    error: ApiError,
  }),
).middleware(Authenticated) {}

/** One choice of a voice picker. */
export const VoiceOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
})
export type VoiceOption = typeof VoiceOption.Type

/** The voice lists the settings form shows. */
export const VoiceLists = Schema.Struct({
  geminiVoices: Schema.Array(VoiceOption),
  fishVoices: Schema.Array(VoiceOption),
})
export type VoiceLists = typeof VoiceLists.Type

export class VoicesRpc extends RpcGroup.make(
  Rpc.make('voicesList', {
    success: VoiceLists,
    error: ApiError,
  }),
).middleware(Authenticated) {}

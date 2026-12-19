import { Context, Effect, Layer, Schema } from 'effect'
import { Query, UiRpc } from 'effect/ui'
import {
  ProfileEdit,
  ProfileRpc,
  SettingsRpc,
  Student,
  VoicesRpc,
  type Viewer,
} from '@monogatari/rpc'
import { ApiRpc, type ApiRpcClient } from '../platform/rpc.ts'

export const SessionResult = Schema.NullOr(
  Schema.Struct({
    userId: Schema.NullOr(Schema.Int),
    admin: Schema.Boolean,
    name: Schema.String,
    level: Schema.String,
  }),
)
export type SessionResult = typeof SessionResult.Type

/** The RPC client the queries call, provided at the root from `platform/rpc.ts`. */
export class WebRpc extends Context.Service<WebRpc, ApiRpcClient>()('monogatari/web/WebRpc') {
  /** The browser's RPC client, from `platform/rpc.ts`. */
  static readonly layer = Layer.effect(WebRpc, ApiRpc).pipe(Layer.provide(ApiRpc.layer))
}

export class GetSession extends Query.Service<GetSession>()('web/GetSession', {
  success: SessionResult,
  staleTime: '30 seconds',
  // The API Worker answers 401 with an `ApiError` when there is no session.
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* WebRpc
      return () =>
        rpc.sessionGet().pipe(
          Effect.map((session) => session.viewer),
          Effect.catch(() => Effect.succeed(null)),
        )
    }),
  )
}

/** A profile: the student, their recent notes, and whether the viewer may edit. */
export const ProfileResult = Schema.Struct({
  student: Student,
  notes: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      target: Schema.String,
      outcome: Schema.String,
      note: Schema.String,
      at: Schema.String,
    }),
  ),
  canEdit: Schema.Boolean,
})
export type ProfileResult = typeof ProfileResult.Type

/** Invalidation tags for the queries that change after a write. */
export const ProfileTag = Query.Tag('profile')
export const StudentsTag = Query.Tag('students')

/** `profileGet`: the viewer's own profile, or the student the admin names. */
export class GetProfile extends UiRpc.QueryService<GetProfile>()('web/GetProfile', {
  group: ProfileRpc,
  client: WebRpc,
  tag: 'profileGet',
  args: { id: Schema.optionalKey(Schema.Int) },
  request: ({ id }) => ({ payload: id === undefined ? {} : { id } }),
  staleTime: '10 seconds',
  tags: [ProfileTag],
}) {}

/** `profileSave`: edits one student's profile. */
export class ProfileSave extends UiRpc.CommandService<ProfileSave>()('web/ProfileSave', {
  group: ProfileRpc,
  client: WebRpc,
  tag: 'profileSave',
  args: { id: Schema.Int, edit: ProfileEdit },
  request: ({ id, edit }) => ({ payload: { id, edit } }),
}) {}

/** `studentsList`: every student, for the admin's wall. */
export class StudentsList extends UiRpc.QueryService<StudentsList>()('web/StudentsList', {
  group: ProfileRpc,
  client: WebRpc,
  tag: 'studentsList',
  staleTime: '5 seconds',
  tags: [StudentsTag, ProfileTag],
}) {}

/** `studentsDelete`: the admin deletes a student and their notes. */
export class StudentDelete extends UiRpc.CommandService<StudentDelete>()('web/StudentDelete', {
  group: ProfileRpc,
  client: WebRpc,
  tag: 'studentsDelete',
  args: { id: Schema.Int },
  request: ({ id }) => ({ payload: { id } }),
  invalidates: () => [StudentsTag, ProfileTag],
}) {}

/** The saved settings as the browser sees them: secrets are only `*Set` flags. */
export const WireSettings = Schema.Struct({
  geminiKeySet: Schema.Boolean,
  fishKeySet: Schema.Boolean,
  speechEngine: Schema.Literals(['gemini-tts', 'fish']),
  geminiVoice: Schema.String,
  fishVoice: Schema.String,
  fishModel: Schema.Literals(['s3-pro', 's3-pro-free']),
  passphrase: Schema.String,
  openRouterKeySet: Schema.Boolean,
  openCodeKeySet: Schema.Boolean,
  subQKeySet: Schema.Boolean,
  proxyTokenSet: Schema.Boolean,
  proxyUrl: Schema.String,
  storyModel: Schema.String,
})
export type WireSettings = typeof WireSettings.Type

/** `settingsGet`: the admin only. */
export class GetSettings extends UiRpc.QueryService<GetSettings>()('web/GetSettings', {
  group: SettingsRpc,
  client: WebRpc,
  tag: 'settingsGet',
  staleTime: '30 seconds',
}) {}

/** The voice choices: Gemini's prebuilt voices and Fish Audio's presets. */
export const VoiceOption = Schema.Struct({ id: Schema.String, label: Schema.String })
export const VoiceLists = Schema.Struct({
  geminiVoices: Schema.Array(VoiceOption),
  fishVoices: Schema.Array(VoiceOption),
})
export type VoiceLists = typeof VoiceLists.Type

/** `voicesList`: the admin only. */
export class GetVoices extends UiRpc.QueryService<GetVoices>()('web/GetVoices', {
  group: VoicesRpc,
  client: WebRpc,
  tag: 'voicesList',
  staleTime: '5 minutes',
}) {}

export type { Viewer }

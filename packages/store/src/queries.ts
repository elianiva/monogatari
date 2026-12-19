import * as Effect from 'effect/Effect'
import { Schema } from 'effect'
import { Sql, StoreError } from './Sql.ts'

/**
 * One student profile. `level` is one of the 15 JLPT steps in `LEVELS`, such
 * as `Low N5` or `Mid N4`.
 */
export const Student = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  reading: Schema.String,
  level: Schema.String,
  goals: Schema.String,
})
export type Student = typeof Student.Type

/** What the admin edits on a profile. */
export const StudentEdit = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  reading: Schema.String,
  level: Schema.String,
  goals: Schema.String,
})
export type StudentEdit = typeof StudentEdit.Type

export const DEFAULT_LEVEL = 'Low N5'

/** A note to review: a word looked up or a mistake from practice. */
export const Note = Schema.Struct({
  id: Schema.Int,
  target: Schema.String,
  outcome: Schema.String,
  note: Schema.String,
  at: Schema.String,
})
export type Note = typeof Note.Type

/** The speech engines a room can use. */
export const SPEECH_ENGINES = ['gemini-tts', 'fish'] as const
export const SpeechEngine = Schema.Literals(SPEECH_ENGINES)
export type SpeechEngine = typeof SpeechEngine.Type

/** Fish Audio plans. An empty `fishModel` is S3 Pro. */
export const FISH_MODELS = ['s3-pro', 's3-pro-free'] as const
export const FishModel = Schema.Literals(FISH_MODELS)
export type FishModel = typeof FishModel.Type

/**
 * The settings the admin saves. Secrets are kept as stored; the browser only
 * ever receives whether each one is set.
 */
export const Settings = Schema.Struct({
  geminiKey: Schema.String,
  fishKey: Schema.String,
  speechEngine: SpeechEngine,
  geminiVoice: Schema.String,
  fishVoice: Schema.String,
  fishModel: Schema.String,
  passphrase: Schema.String,
  openRouterKey: Schema.String,
  openCodeKey: Schema.String,
  subQKey: Schema.String,
  proxyToken: Schema.String,
  proxyUrl: Schema.String,
  storyModel: Schema.String,
})
export type Settings = typeof Settings.Type

/** The settings form's fields. A blank secret keeps the saved value. */
export const SettingsEdit = Schema.Struct({
  geminiKey: Schema.String,
  fishKey: Schema.String,
  speechEngine: SpeechEngine,
  geminiVoice: Schema.String,
  fishVoice: Schema.String,
  fishModel: Schema.String,
  passphrase: Schema.String,
  openRouterKey: Schema.String,
  openCodeKey: Schema.String,
  subQKey: Schema.String,
  proxyToken: Schema.String,
  proxyUrl: Schema.String,
  storyModel: Schema.String,
})
export type SettingsEdit = typeof SettingsEdit.Type

export const DEFAULT_SETTINGS: Settings = {
  geminiKey: '',
  fishKey: '',
  speechEngine: 'gemini-tts',
  geminiVoice: 'Aoede',
  fishVoice: '',
  fishModel: '',
  passphrase: '',
  openRouterKey: '',
  openCodeKey: '',
  subQKey: '',
  proxyToken: '',
  proxyUrl: '',
  storyModel: '',
}

/** The stored key of each settings field. */
const SETTING_KEYS: Readonly<Record<keyof SettingsEdit, string>> = {
  geminiKey: 'gemini_key',
  fishKey: 'fish_key',
  speechEngine: 'speech_engine',
  geminiVoice: 'gemini_voice',
  fishVoice: 'fish_voice',
  fishModel: 'fish_model',
  passphrase: 'room_passphrase',
  openRouterKey: 'openrouter_key',
  openCodeKey: 'opencode_key',
  subQKey: 'subq_key',
  proxyToken: 'proxy_token',
  proxyUrl: 'proxy_url',
  storyModel: 'story_model',
}

/** Secret fields whose stored key is a secret: a blank field keeps the saved value. */
const SECRET_FIELDS: ReadonlyArray<keyof SettingsEdit> = [
  'geminiKey',
  'fishKey',
  'openRouterKey',
  'openCodeKey',
  'subQKey',
  'proxyToken',
]

const settingFieldKeys: ReadonlyArray<keyof SettingsEdit> = [
  'geminiKey',
  'fishKey',
  'speechEngine',
  'geminiVoice',
  'fishVoice',
  'fishModel',
  'passphrase',
  'openRouterKey',
  'openCodeKey',
  'subQKey',
  'proxyToken',
  'proxyUrl',
  'storyModel',
]
const SETTING_FIELDS: ReadonlyArray<keyof SettingsEdit> = settingFieldKeys

/** The duration a failed sign-in counts for, in milliseconds. */
export const SIGNIN_FAILURE_WINDOW_MS = 10 * 60 * 1000

/** The most failed sign-ins one address may make in the window. */
export const MAX_SIGNIN_FAILURES = 5

const decodeStudent = Schema.decodeUnknownSync(Student)
const decodeNote = Schema.decodeUnknownSync(Note)

const failure = (cause: unknown): StoreError =>
  new StoreError({ message: cause instanceof Error ? cause.message : String(cause) })

const allRows = <A>(
  sql: string,
  params: ReadonlyArray<string | number | null>,
  decode: (row: unknown) => A,
): Effect.Effect<ReadonlyArray<A>, StoreError, Sql> =>
  Effect.gen(function* () {
    const db = yield* Sql
    const found = yield* db.all(sql, params)
    return found.map(decode)
  })

const exec = (
  sql: string,
  params: ReadonlyArray<string | number | null>,
): Effect.Effect<Readonly<{ changes: number; lastRowId: number }>, StoreError, Sql> =>
  Effect.gen(function* () {
    const db = yield* Sql
    return yield* db.run(sql, params)
  })

const STUDENT_COLUMNS = 'id, name, reading, level, goals'

export const studentsList = Effect.fn('Store.studentsList')(function* () {
  return yield* allRows(
    `SELECT ${STUDENT_COLUMNS} FROM users ORDER BY name COLLATE NOCASE`,
    [],
    decodeStudent,
  )
})

export const studentById = Effect.fn('Store.studentById')(function* (id: number) {
  const found = yield* allRows(
    `SELECT ${STUDENT_COLUMNS} FROM users WHERE id = ?`,
    [id],
    decodeStudent,
  )
  return found[0]
})

export const studentByName = Effect.fn('Store.studentByName')(function* (name: string) {
  const found = yield* allRows(
    `SELECT ${STUDENT_COLUMNS} FROM users WHERE name = ?`,
    [name],
    decodeStudent,
  )
  return found[0]
})

/**
 * Returns the profile with this name, creating it on first sign-in. The name
 * is unique without regard to case, so a matching profile comes back whatever
 * its capitalization.
 */
export const studentFindOrCreate = Effect.fn('Store.studentFindOrCreate')(function* (name: string) {
  const existing = yield* studentByName(name)
  if (existing !== undefined) return existing
  const created = yield* exec('INSERT INTO users(name, level) VALUES(?, ?)', [name, DEFAULT_LEVEL])
  const student = yield* studentById(created.lastRowId)
  if (student === undefined) {
    return yield* new StoreError({ message: 'The new profile could not be read back.' })
  }
  return student
})

/** Updates a profile. A name another profile uses fails with `StoreError`. */
export const studentSave = Effect.fn('Store.studentSave')(function* (edit: StudentEdit) {
  yield* exec('UPDATE users SET name = ?, reading = ?, level = ?, goals = ? WHERE id = ?', [
    edit.name,
    edit.reading,
    edit.level,
    edit.goals,
    edit.id,
  ])
  const student = yield* studentById(edit.id)
  if (student === undefined) {
    return yield* new StoreError({ message: 'That profile does not exist.' })
  }
  return student
})

/** Deletes a profile and its notes. */
export const studentDelete = Effect.fn('Store.studentDelete')(function* (id: number) {
  const db = yield* Sql
  yield* db.batch([
    { sql: 'DELETE FROM notes WHERE user_id = ?', params: [id] },
    { sql: 'DELETE FROM users WHERE id = ?', params: [id] },
  ])
})

/** A student's latest notes, newest first. */
export const notesList = Effect.fn('Store.notesList')(function* (userId: number, limit: number) {
  return yield* allRows(
    'SELECT id, target, outcome, note, at FROM notes WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    [userId, limit],
    decodeNote,
  )
})

const SettingRow = Schema.Struct({ key: Schema.String, value: Schema.String })
const decodeSetting = Schema.decodeUnknownOption(SettingRow)

export const settingsGet = Effect.fn('Store.settingsGet')(function* () {
  const db = yield* Sql
  const found = yield* db.all('SELECT key, value FROM settings', [])
  const stored = new Map<string, string>()
  for (const row of found) {
    const entry = decodeSetting(row)
    if (entry._tag === 'Some') stored.set(entry.value.key, entry.value.value)
  }
  const pick = (field: keyof Settings, fallback: string): string =>
    stored.get(SETTING_KEYS[field]) ?? fallback
  const engine = stored.get(SETTING_KEYS.speechEngine)
  const fishModel = stored.get(SETTING_KEYS.fishModel)
  return {
    geminiKey: pick('geminiKey', DEFAULT_SETTINGS.geminiKey),
    fishKey: pick('fishKey', DEFAULT_SETTINGS.fishKey),
    speechEngine: SPEECH_ENGINES.find((value) => value === engine) ?? DEFAULT_SETTINGS.speechEngine,
    geminiVoice: pick('geminiVoice', DEFAULT_SETTINGS.geminiVoice),
    fishVoice: pick('fishVoice', DEFAULT_SETTINGS.fishVoice),
    fishModel: FISH_MODELS.find((value) => value === fishModel) ?? DEFAULT_SETTINGS.fishModel,
    passphrase: pick('passphrase', DEFAULT_SETTINGS.passphrase),
    openRouterKey: pick('openRouterKey', DEFAULT_SETTINGS.openRouterKey),
    openCodeKey: pick('openCodeKey', DEFAULT_SETTINGS.openCodeKey),
    subQKey: pick('subQKey', DEFAULT_SETTINGS.subQKey),
    proxyToken: pick('proxyToken', DEFAULT_SETTINGS.proxyToken),
    proxyUrl: pick('proxyUrl', DEFAULT_SETTINGS.proxyUrl),
    storyModel: pick('storyModel', DEFAULT_SETTINGS.storyModel),
  } satisfies Settings
})

/**
 * Writes the settings in one transaction. A blank secret field keeps the saved
 * secret, as the Go form did. Every other field is trimmed and stored, even
 * when empty.
 */
export const settingsSave = Effect.fn('Store.settingsSave')(function* (edit: SettingsEdit) {
  const db = yield* Sql
  const statements = SETTING_FIELDS.flatMap((field) => {
    const value = edit[field].trim()
    if (SECRET_FIELDS.includes(field) && value === '') return []
    return [
      {
        sql: 'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        params: [SETTING_KEYS[field], value],
      },
    ]
  })
  yield* db.batch(statements)
  return yield* settingsGet()
})

/**
 * Counts a sign-in try for an address. Returns false when the address has
 * already used its tries in the window, so the caller refuses the attempt.
 * The try counts as a failure until `signinFailureRelease` gives it back.
 */
export const signinFailureAttempt = Effect.fn('Store.signinFailureAttempt')(function* (
  address: string,
  now: number,
) {
  const db = yield* Sql
  const since = now - SIGNIN_FAILURE_WINDOW_MS
  yield* db.batch([
    { sql: 'DELETE FROM signin_failures WHERE address = ? AND at < ?', params: [address, since] },
  ])
  const recent = yield* db.all('SELECT at FROM signin_failures WHERE address = ? AND at >= ?', [
    address,
    since,
  ])
  if (recent.length >= MAX_SIGNIN_FAILURES) return false
  yield* db.run('INSERT INTO signin_failures(address, at) VALUES(?, ?)', [address, now])
  return true
})

/** Gives back a try that was not a wrong password. */
export const signinFailureRelease = Effect.fn('Store.signinFailureRelease')(function* (
  address: string,
  now: number,
) {
  const db = yield* Sql
  const since = now - SIGNIN_FAILURE_WINDOW_MS
  yield* db.run(
    'DELETE FROM signin_failures WHERE rowid = (SELECT rowid FROM signin_failures WHERE address = ? AND at >= ? ORDER BY at DESC, rowid DESC LIMIT 1)',
    [address, since],
  )
})

/** Removes sign-in failures older than the window. */
export const signinFailuresPrune = Effect.fn('Store.signinFailuresPrune')(function* (now: number) {
  const db = yield* Sql
  yield* db.run('DELETE FROM signin_failures WHERE at < ?', [now - SIGNIN_FAILURE_WINDOW_MS])
})

export { failure as storeFailure }

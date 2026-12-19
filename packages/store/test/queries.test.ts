import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import * as Sql from '../src/Sql.ts'
import * as queries from '../src/queries.ts'
import { migrate, sqliteLayer } from '../src/sqlite.ts'

const migration = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8')

const fresh = () => {
  const db = new DatabaseSync(':memory:')
  migrate(db, [migration])
  return sqliteLayer(db)
}

describe('store', () => {
  it.effect('creates a profile on first sign-in and finds it by name', () =>
    Effect.gen(function* () {
      const first = yield* queries.studentFindOrCreate('Budi')
      expect(first).toEqual({ id: 1, name: 'Budi', reading: '', level: 'Low N5', goals: '' })
      const again = yield* queries.studentFindOrCreate('budi')
      expect(again.id).toBe(first.id)
      const all = yield* queries.studentsList()
      expect(all).toHaveLength(1)
    }).pipe(Effect.provide(fresh())),
  )

  it.effect('saves a profile and refuses a name another student uses', () =>
    Effect.gen(function* () {
      const budi = yield* queries.studentFindOrCreate('Budi')
      yield* queries.studentFindOrCreate('Sari')
      const saved = yield* queries.studentSave({
        ...budi,
        reading: 'ブディ',
        level: 'Mid N4',
        goals: 'Casual talk',
      })
      expect(saved).toMatchObject({ reading: 'ブディ', level: 'Mid N4', goals: 'Casual talk' })
      const error = yield* Effect.flip(queries.studentSave({ ...budi, name: 'sari' }))
      expect(error._tag).toBe('StoreError')
      expect(error.message).toContain('UNIQUE')
    }).pipe(Effect.provide(fresh())),
  )

  it.effect('deletes a profile and its notes', () =>
    Effect.gen(function* () {
      const budi = yield* queries.studentFindOrCreate('Budi')
      const sql = yield* Sql.Sql
      yield* sql.run('INSERT INTO notes(user_id, target, outcome, note) VALUES(?, ?, ?, ?)', [
        budi.id,
        '食べる',
        'correct',
        '',
      ])
      expect(yield* queries.notesList(budi.id, 20)).toHaveLength(1)
      yield* queries.studentDelete(budi.id)
      expect(yield* queries.studentById(budi.id)).toBeUndefined()
      expect(yield* queries.notesList(budi.id, 20)).toHaveLength(0)
    }).pipe(Effect.provide(fresh())),
  )

  it.effect('keeps a saved secret when the form leaves the secret field blank', () =>
    Effect.gen(function* () {
      const defaults = yield* queries.settingsGet()
      expect(defaults.speechEngine).toBe('gemini-tts')
      expect(defaults.geminiVoice).toBe('Aoede')
      const saved = yield* queries.settingsSave({
        ...defaults,
        geminiKey: 'gem-secret',
        fishKey: 'fish-secret',
        speechEngine: 'fish',
        fishVoice: 'abc',
        fishModel: 's3-pro-free',
        passphrase: 'sesame',
        proxyUrl: 'https://proxy.test',
        storyModel: 'gemini:gemini-4',
      })
      expect(saved.geminiKey).toBe('gem-secret')
      expect(saved.passphrase).toBe('sesame')
      const kept = yield* queries.settingsSave({
        ...saved,
        geminiKey: '  ',
        fishKey: '',
        passphrase: '',
      })
      expect(kept.geminiKey).toBe('gem-secret')
      expect(kept.fishKey).toBe('fish-secret')
      expect(kept.passphrase).toBe('')
      expect(kept.fishModel).toBe('s3-pro-free')
    }).pipe(Effect.provide(fresh())),
  )

  it.effect('limits failed sign-ins per address and gives back a successful try', () =>
    Effect.gen(function* () {
      const now = 1_000_000
      for (let i = 0; i < queries.MAX_SIGNIN_FAILURES; i++) {
        expect(yield* queries.signinFailureAttempt('9.9.9.9', now + i)).toBe(true)
      }
      expect(yield* queries.signinFailureAttempt('9.9.9.9', now + 10)).toBe(false)
      expect(yield* queries.signinFailureAttempt('8.8.8.8', now + 10)).toBe(true)
      yield* queries.signinFailureRelease('8.8.8.8', now + 10)
      for (let i = 0; i < queries.MAX_SIGNIN_FAILURES; i++) {
        expect(yield* queries.signinFailureAttempt('8.8.8.8', now + 20 + i)).toBe(true)
      }
      expect(yield* queries.signinFailureAttempt('8.8.8.8', now + 30)).toBe(false)
      // After the window, the address can try again.
      expect(
        yield* queries.signinFailureAttempt(
          '9.9.9.9',
          now + queries.SIGNIN_FAILURE_WINDOW_MS + 100,
        ),
      ).toBe(true)
    }).pipe(Effect.provide(fresh())),
  )
})

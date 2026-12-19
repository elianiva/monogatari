import { Context, type Effect } from 'effect'

/** A student profile. */
export type Student = Readonly<{
  id: number
  name: string
  reading: string
  level: string
  goals: string
}>

/** Why a store operation failed. */
export type StoreError = Readonly<{ message: string }>

/**
 * The accounts context's view of the durable store: student profiles and the
 * failed sign-in log. The context depends on this interface; the D1 adapter
 * in `platform` implements it.
 */
export class AccountsStore extends Context.Service<
  AccountsStore,
  Readonly<{
    studentByName: (name: string) => Effect.Effect<Student | undefined, StoreError>
    studentFindOrCreate: (name: string) => Effect.Effect<Student, StoreError>
    studentById: (id: number) => Effect.Effect<Student | undefined, StoreError>
    studentSave: (edit: Student) => Effect.Effect<Student, StoreError>
    /** Counts a try; false when the address has none left in the window. */
    signinFailureAttempt: (address: string, now: number) => Effect.Effect<boolean, StoreError>
    /** Gives back a try that was not a wrong password. */
    signinFailureRelease: (address: string, now: number) => Effect.Effect<void, StoreError>
  }>
>()('monogatari/backend/AccountsStore') {}

/** The settings the sign-in route reads: only the room passphrase matters here. */
export class PassphraseStore extends Context.Service<
  PassphraseStore,
  Readonly<{ passphrase: Effect.Effect<string, StoreError> }>
>()('monogatari/backend/PassphraseStore') {}

/** The current wall clock, in milliseconds since the epoch. */
export class Clock extends Context.Service<Clock, { readonly nowMillis: Effect.Effect<number> }>()(
  'monogatari/backend/Clock',
) {}

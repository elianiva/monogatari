import { Context, type Effect } from 'effect'

/** A student profile. */
export type Student = Readonly<{
  id: number
  name: string
  reading: string
  level: string
  goals: string
}>

/** One review note on a student. */
export type Note = Readonly<{
  id: number
  target: string
  outcome: string
  note: string
  at: string
}>

/** Why a profile store operation failed. */
export type ProfileStoreError = Readonly<{ message: string }>

/**
 * The profile context's view of the durable store. The context depends on
 * this interface; the D1 adapter in `platform` implements it.
 */
export class ProfileStore extends Context.Service<
  ProfileStore,
  Readonly<{
    studentById: (id: number) => Effect.Effect<Student | undefined, ProfileStoreError>
    studentSave: (edit: Student) => Effect.Effect<Student, ProfileStoreError>
    studentsList: () => Effect.Effect<ReadonlyArray<Student>, ProfileStoreError>
    studentFindOrCreate: (name: string) => Effect.Effect<Student, ProfileStoreError>
    studentDelete: (id: number) => Effect.Effect<void, ProfileStoreError>
    notesList: (
      userId: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<Note>, ProfileStoreError>
  }>
>()('monogatari/backend/ProfileStore') {}

import * as Effect from 'effect/Effect'
import { ApiError, ProfileRpc, ViewerService } from '@monogatari/rpc'
import { ProfileStore, type ProfileStoreError } from './store.ts'

/** How many recent notes a profile shows. */
const NOTE_LIMIT = 20

const storeFailure = (error: ProfileStoreError) =>
  new ApiError({
    message: error.message.includes('UNIQUE') ? 'Someone already uses that name.' : error.message,
  })

const denied = () => new ApiError({ message: 'Admins only.' })

/**
 * Profile, student list, and review-note RPCs. A student can read and edit
 * only their own profile; the admin can do so for any student, list, add, and
 * delete them.
 */
export const ProfileHandlers = ProfileRpc.toLayer(
  Effect.gen(function* () {
    const store = yield* ProfileStore

    const readProfile = Effect.fn('Profile.readProfile')(function* (id: number) {
      const student = yield* store.studentById(id).pipe(Effect.mapError(storeFailure))
      if (student === undefined)
        return yield* new ApiError({ message: 'That profile does not exist.' })
      const notes = yield* store.notesList(id, NOTE_LIMIT).pipe(Effect.mapError(storeFailure))
      return { student, notes, canEdit: true }
    })

    return ProfileRpc.of({
      profileGet: Effect.fn('Profile.profileGet')(function* (input) {
        const viewer = yield* ViewerService
        const id = viewer.admin ? (input.id ?? viewer.userId) : viewer.userId
        if (id === null) return yield* new ApiError({ message: 'Choose a student.' })
        return yield* readProfile(id)
      }),

      profileSave: Effect.fn('Profile.profileSave')(function* (input) {
        const viewer = yield* ViewerService
        if (!viewer.admin && input.id !== viewer.userId) {
          return yield* new ApiError({ message: 'You can only edit your own profile.' })
        }
        const name = input.edit.name.trim()
        if (name === '') return yield* new ApiError({ message: "Name can't be empty." })
        const saved = yield* store
          .studentSave({
            id: input.id,
            name,
            reading: input.edit.reading.trim(),
            level: input.edit.level,
            goals: input.edit.goals.trim(),
          })
          .pipe(Effect.mapError(storeFailure))
        const notes = yield* store
          .notesList(saved.id, NOTE_LIMIT)
          .pipe(Effect.mapError(storeFailure))
        return { student: saved, notes, canEdit: true }
      }),

      studentsList: Effect.fn('Profile.studentsList')(function* () {
        const viewer = yield* ViewerService
        if (!viewer.admin) return yield* denied()
        return yield* store.studentsList().pipe(Effect.mapError(storeFailure))
      }),

      studentsAdd: Effect.fn('Profile.studentsAdd')(function* (input) {
        const viewer = yield* ViewerService
        if (!viewer.admin) return yield* denied()
        const name = input.name.trim()
        if (name === '') return yield* new ApiError({ message: 'Enter a name.' })
        return yield* store.studentFindOrCreate(name).pipe(Effect.mapError(storeFailure))
      }),

      studentsDelete: Effect.fn('Profile.studentsDelete')(function* (input) {
        const viewer = yield* ViewerService
        if (!viewer.admin) return yield* denied()
        yield* store.studentDelete(input.id).pipe(Effect.mapError(storeFailure))
      }),
    })
  }),
)

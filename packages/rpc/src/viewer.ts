import { Schema } from 'effect'

/**
 * Who is signed in, as the browser and the Room Worker see them. The admin has
 * no profile; a student has one with a name and a JLPT level. `viewer` is the
 * schema of the RPC middleware's provided service, and of the
 * `x-monogatari-viewer` header the API Worker sets when it forwards a Room
 * upgrade.
 */
export const Viewer = Schema.Struct({
  userId: Schema.NullOr(Schema.Finite),
  admin: Schema.Boolean,
  name: Schema.String,
  level: Schema.String,
})
export type Viewer = typeof Viewer.Type

/** The name the admin is shown under. */
export const ADMIN_NAME = 'Admin'

export const adminViewer = (): Viewer => ({
  userId: null,
  admin: true,
  name: ADMIN_NAME,
  level: '',
})

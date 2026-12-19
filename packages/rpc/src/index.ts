export { ApiError } from './errors.ts'
export { API_PREFIX, ROOM_PATH, RPC_PATH, SESSION_PATH } from './paths.ts'
export { SystemRpc, SystemStatus } from './system.ts'
export { Authenticated, ViewerService } from './middleware.ts'
export { Viewer, ADMIN_NAME, adminViewer } from './viewer.ts'
export {
  Session,
  SessionRpc,
  Student,
  StudentList,
  Note,
  Profile,
  ProfileEdit,
  ProfileEditInput,
  SPEECH_ENGINES,
  SpeechEngine,
  FISH_MODELS,
  FishModel,
  Settings,
  SettingsInput,
  ProfileRpc,
  SettingsRpc,
  VoiceOption,
  VoiceLists,
  VoicesRpc,
} from './accounts.ts'

import { SessionRpc, ProfileRpc, SettingsRpc, VoicesRpc } from './accounts.ts'
import { Authenticated } from './middleware.ts'
import { SystemRpc } from './system.ts'

/**
 * The complete wire contract served by the API Worker. Every procedure runs
 * under the `Authenticated` middleware: it reads the session cookie and
 * provides the viewer. The browser calls this group through the website origin.
 */
export class Api extends SystemRpc.merge(SessionRpc)
  .merge(ProfileRpc)
  .merge(SettingsRpc)
  .merge(VoicesRpc)
  .middleware(Authenticated) {}

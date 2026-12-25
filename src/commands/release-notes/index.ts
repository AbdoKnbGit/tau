import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'

const releaseNotes: Command = {
  description: 'View release notes',
  name: 'release-notes',
  type: 'local-jsx',
  immediate: true,
  isEnabled: () => !getIsNonInteractiveSession(),
  load: () => import('./release-notes-dialog.js'),
}

export const releaseNotesNonInteractive: Command = {
  description: 'View release notes',
  name: 'release-notes',
  type: 'local',
  supportsNonInteractive: true,
  isEnabled: () => getIsNonInteractiveSession(),
  load: () => import('./release-notes.js'),
}

export default releaseNotes

import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'

const statistics = {
  type: 'local-jsx',
  name: 'statistics',
  description: 'Show current session statistics',
  immediate: true,
  isEnabled: () => !getIsNonInteractiveSession(),
  load: () => import('./statistics-dialog.js'),
} satisfies Command

export const statisticsNonInteractive: Command = {
  type: 'local',
  name: 'statistics',
  description: 'Show current session statistics',
  supportsNonInteractive: true,
  isEnabled: () => getIsNonInteractiveSession(),
  load: () => import('./statistics.js'),
}

export default statistics

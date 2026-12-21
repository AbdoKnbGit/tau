import type { Command } from '../../commands.js'

const history = {
  description:
    'Browse the conversation by message: what happened for each, with every edit as a diff',
  name: 'history',
  argumentHint: '',
  type: 'local',
  supportsNonInteractive: false,
  load: () => import('./history.js'),
} satisfies Command

export default history

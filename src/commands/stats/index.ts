import type { Command } from '../../commands.js'

const stats = {
  type: 'local-jsx',
  name: 'stats',
  description: 'Show your Tau usage statistics and activity',
  immediate: true,
  load: () => import('./stats.js'),
} satisfies Command

export default stats

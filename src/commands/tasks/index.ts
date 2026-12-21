import type { Command } from '../../commands.js'

const tasks = {
  type: 'local-jsx',
  name: 'tasks',
  aliases: ['bashes'],
  description: 'List and manage background tasks',
  // Opens while Tau is working: it only shows a list, nothing is sent.
  immediate: true,
  load: () => import('./tasks.js'),
} satisfies Command

export default tasks

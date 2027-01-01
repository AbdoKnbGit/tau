import type { Command } from '../../commands.js'

const memory: Command = {
  type: 'local-jsx',
  name: 'memory',
  description: 'Edit Tau memory files, or clean up old notes',
  argumentHint: '[clean | undo]',
  load: () => import('./memory.js'),
}

export default memory

import type { Command } from '../../commands.js'

const learn: Command = {
  type: 'local-jsx',
  name: 'learn',
  description: 'Keep what holds in all your projects: off, ask or on',
  argumentHint: '[on | ask | off | undo | a sentence]',
  load: () => import('./learn.js'),
}

export default learn

import type { Command } from '../../commands.js'

const children = {
  type: 'local-jsx',
  name: 'children',
  description:
    'List the subagents of this session, running and finished, and open one',
  // Opens while Tau is working: it only shows a list, nothing is sent.
  immediate: true,
  load: () => import('./children.js'),
} satisfies Command

export default children

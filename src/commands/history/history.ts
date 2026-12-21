import type { LocalCommandResult } from '../../commands.js'
import type { ToolUseContext } from '../../Tool.js'

// Opens the Ctrl+O navigator on its list of every message you sent.
export async function call(
  _args: string,
  context: ToolUseContext,
): Promise<LocalCommandResult> {
  context.openTranscriptNavigator?.()
  return { type: 'skip' }
}

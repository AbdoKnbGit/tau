import * as React from 'react'
import { RefreshableDialog } from '../../components/RefreshableDialog.js'
import { Ansi } from '../../ink.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { getStatisticsText } from './statistics.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
}

function StatisticsDialog({ onDone, context }: Props): React.ReactNode {
  const load = React.useCallback(
    async (signal: AbortSignal) => {
      const text = await getStatisticsText(
        { ...context, messages: context.getLatestMessages() },
        signal,
      )
      // The first line is the window's title.
      return text.slice(text.indexOf('\n') + 1)
    },
    [context],
  )
  return (
    <RefreshableDialog
      title="Session statistics"
      load={load}
      onClose={() =>
        onDone('Statistics dialog dismissed', { display: 'system' })
      }
    >
      {text => <Ansi>{text}</Ansi>}
    </RefreshableDialog>
  )
}

export const call: LocalJSXCommandCall = async (onDone, context) => {
  if (context.unattended) {
    onDone(await getStatisticsText(context))
    return null
  }
  return <StatisticsDialog onDone={onDone} context={context} />
}

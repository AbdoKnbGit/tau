import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ConfigurableShortcutHint } from '../../components/ConfigurableShortcutHint.js'
import { Byline } from '../../components/design-system/Byline.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Ansi, Text, useInput } from '../../ink.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
  LocalJSXCommandContext,
} from '../../types/command.js'
import { getStatisticsText } from './statistics.js'

type Props = {
  onDone: LocalJSXCommandOnDone
  context: LocalJSXCommandContext
}

type ReportState = {
  text: string | undefined
  error: string | null
  isLoading: boolean
}

function StatisticsDialog({ onDone, context }: Props): ReactNode {
  const [report, setReport] = useState<ReportState>({
    text: undefined,
    error: null,
    isLoading: true,
  })
  const requestId = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const isLoadingRef = useRef(false)

  const refresh = useCallback(async () => {
    if (isLoadingRef.current) return
    isLoadingRef.current = true
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const currentRequest = ++requestId.current
    const currentContext = {
      ...context,
      messages: context.getLatestMessages(),
    }
    setReport((previous) => ({ ...previous, error: null, isLoading: true }))

    try {
      const text = await getStatisticsText(currentContext, controller.signal)
      if (currentRequest === requestId.current) {
        setReport((previous) => ({ ...previous, text, error: null }))
      }
    } catch (error: unknown) {
      if (currentRequest === requestId.current && !controller.signal.aborted) {
        setReport((previous) => ({
          ...previous,
          error: error instanceof Error ? error.message : String(error),
        }))
      }
    } finally {
      if (currentRequest === requestId.current) {
        isLoadingRef.current = false
        setReport((previous) => ({ ...previous, isLoading: false }))
      }
    }
  }, [context])

  useEffect(() => {
    void refresh()
    return () => {
      requestId.current += 1
      isLoadingRef.current = false
      controllerRef.current?.abort()
    }
  }, [refresh])

  useInput((input) => {
    if (
      input.toLowerCase() === 'r' &&
      !isLoadingRef.current &&
      !report.isLoading
    ) {
      void refresh()
    }
  })

  return (
    <Dialog
      title="Session statistics"
      onCancel={() =>
        onDone('Statistics dialog dismissed', { display: 'system' })
      }
      inputGuide={() => (
        <Byline>
          <Text>r refresh</Text>
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Statistics"
            fallback="Esc"
            description="close"
          />
        </Byline>
      )}
    >
      {report.error ? (
        <Text color="error">Failed to load statistics: {report.error}</Text>
      ) : null}
      {report.text === undefined && report.isLoading ? (
        <Text dimColor>Loading statistics...</Text>
      ) : null}
      {report.text !== undefined ? (
        <>
          {report.isLoading ? (
            <Text dimColor>Refreshing statistics...</Text>
          ) : null}
          <Ansi>{report.text}</Ansi>
        </>
      ) : null}
    </Dialog>
  )
}

export const call: LocalJSXCommandCall = async (onDone, context) => (
  <StatisticsDialog onDone={onDone} context={context} />
)

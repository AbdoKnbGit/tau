import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExitState } from '../hooks/useExitOnCtrlCDWithKeybindings.js'
import { Text, useInput } from '../ink.js'
import { errorMessage } from '../utils/errors.js'
import { ConfigurableShortcutHint } from './ConfigurableShortcutHint.js'
import { Byline } from './design-system/Byline.js'
import { Dialog } from './design-system/Dialog.js'

type Props<T> = {
  title: string
  /** Builds the report. The signal aborts when the window closes. A new function loads again: keep it stable. */
  load: (signal: AbortSignal) => Promise<T>
  onClose: () => void
  children: (report: T) => React.ReactNode
}

/**
 * A view-only window. It opens at once and fills in when its report is ready,
 * and `r` builds the report again. One that arrives after the window closed is
 * dropped.
 */
export function RefreshableDialog<T>({
  title,
  load,
  onClose,
  children,
}: Props<T>): React.ReactNode {
  const [report, setReport] = useState<{ content: T; time: string } | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const running = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    if (running.current) return
    const controller = new AbortController()
    running.current = controller
    setIsLoading(true)
    setError(null)
    try {
      const content = await load(controller.signal)
      if (controller.signal.aborted) return
      setReport({ content, time: new Date().toLocaleTimeString() })
    } catch (e: unknown) {
      if (controller.signal.aborted) return
      setError(errorMessage(e))
    }
    running.current = null
    setIsLoading(false)
  }, [load])

  useEffect(() => {
    void refresh()
    return () => {
      running.current?.abort()
      running.current = null
    }
  }, [refresh])

  useInput(input => {
    if (input.toLowerCase() === 'r') void refresh()
  })

  const refreshed = report ? `Refreshed ${report.time}` : undefined
  return (
    <Dialog
      title={title}
      subtitle={isLoading ? (report ? 'Refreshing...' : 'Loading...') : refreshed}
      onCancel={onClose}
      closeOnInterrupt
      inputGuide={(exitState: ExitState) =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            <Text>r refresh</Text>
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description="close"
            />
          </Byline>
        )
      }
    >
      {error ? <Text color="error">Error: {error}</Text> : null}
      {report ? children(report.content) : null}
    </Dialog>
  )
}

import * as React from 'react'
import { useState } from 'react'

import { Select } from '../../components/CustomSelect/select.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import TextInput from '../../components/TextInput.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { Box, Text, useInput } from '../../ink.js'

const PREVIEW_CHARS = 200

function preview(text: string): string {
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text
}

/**
 * Asked before `/goal <description>` replaces a goal that is not finished
 * (active or paused). A finished goal is replaced without asking.
 */
export function ReplaceGoalDialog({
  current,
  next,
  onReplace,
  onCancel,
}: {
  current: string
  next: string
  onReplace: () => void
  onCancel: () => void
}): React.ReactNode {
  return (
    <Dialog title="Replace the current goal?" onCancel={onCancel}>
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text dimColor>Current goal</Text>
          <Text>{preview(current)}</Text>
        </Box>
        <Box flexDirection="column">
          <Text dimColor>New goal</Text>
          <Text>{preview(next)}</Text>
        </Box>
        <Select
          options={[
            { label: 'Replace it and start the new goal', value: 'replace' },
            { label: 'Keep the current goal', value: 'cancel' },
          ]}
          onCancel={onCancel}
          onChange={(value: string) => {
            if (value === 'replace') onReplace()
            else onCancel()
          }}
        />
      </Box>
    </Dialog>
  )
}

/**
 * `/goal edit`: the current description, ready to change. Enter saves it;
 * the goal keeps its turns, tokens, budget and mode.
 *
 * Not a Dialog: a Dialog's key bindings answer y, n and space, which a text
 * field must take as typing. Esc is handled here, and the field's own
 * double-Esc clear is off, so Esc always means cancel.
 */
export function EditGoalDialog({
  description,
  onSubmit,
  onCancel,
}: {
  description: string
  onSubmit: (description: string) => void
  onCancel: () => void
}): React.ReactNode {
  const [value, setValue] = useState(description)
  const [cursorOffset, setCursorOffset] = useState(description.length)
  const { columns } = useTerminalSize()
  useInput((_input, key) => {
    if (key.escape) onCancel()
  })
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" paddingX={1} borderStyle="round" gap={1}>
        <Text bold>Edit the goal</Text>
        <Text dimColor>Change the text, then press Enter to save it.</Text>
        <TextInput
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          columns={Math.max(20, columns - 8)}
          cursorOffset={cursorOffset}
          onChangeCursorOffset={setCursorOffset}
          disableEscapeDoublePress
          focus
          showCursor
        />
      </Box>
      <Box marginLeft={3}>
        <Text dimColor italic>Enter to save · Esc to cancel</Text>
      </Box>
    </Box>
  )
}

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { cancelOnlyInputGuide, Dialog } from '../../components/design-system/Dialog.js'
import { Ansi, Text } from '../../ink.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { getReleaseNotesText } from './release-notes.js'

type Props = {
  onDone: LocalJSXCommandOnDone
}

function ReleaseNotesDialog({ onDone }: Props): ReactNode {
  const [text, setText] = useState<string>()

  useEffect(() => {
    void getReleaseNotesText().then(setText)
  }, [])

  return (
    <Dialog
      title="Release notes"
      onCancel={() =>
        onDone('Release notes dialog dismissed', { display: 'system' })
      }
      inputGuide={cancelOnlyInputGuide}
    >
      {text === undefined ? (
        <Text dimColor>Loading release notes...</Text>
      ) : (
        <Ansi>{text}</Ansi>
      )}
    </Dialog>
  )
}

export const call: LocalJSXCommandCall = async (onDone) => (
  <ReleaseNotesDialog onDone={onDone} />
)

import { mkdirSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import * as React from 'react'
import { Select } from '../../components/CustomSelect/select.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { getRelativeMemoryPath } from '../../components/memory/MemoryUpdateNotification.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { Box, Text } from '../../ink.js'
import {
  getLearnedPath,
  isLearning,
  type Learned,
  learnedForOpening,
  type LearnMode,
  learnMode,
  MAX_LEARNED_BYTES,
  planLearned,
  readLearned,
  saveLearned,
  sentenceOf,
  undoLearned,
} from '../../memdir/learned.js'
import { isAutoMemoryEnabled } from '../../memdir/paths.js'
import { renewKnownList } from '../../memdir/updateMemoryIndex.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { clearMemoryFileCaches } from '../../utils/claudemd.js'
import { errorMessage } from '../../utils/errors.js'
import { wrapInSystemReminder } from '../../utils/messages.js'
import { editFileInEditor } from '../../utils/promptEditor.js'
import { updateSettingsForSource } from '../../utils/settings/settings.js'

const MODES = {
  on: 'Tau saves by itself what holds in all your projects, and shows each line.',
  ask: 'Tau asks before it saves something for all your projects.',
  off: 'Tau saves nothing for all projects, and does not use these sentences.',
} satisfies Record<LearnMode, string>
const NOT_CHOSEN = 'Tau saves nothing for all projects by itself.'
const NO_MEMORY = 'Auto-memory is off, and /learn needs it. /memory turns it on.'
const BYTES_PER_TOKEN = 4
/** Lines of the window around the sentences. */
const OTHER_ROWS = 18

type Answer = { text: string; forModel?: string }

/** The conversation goes on from what it opened with, so it is told of a change. */
function finish(onDone: LocalJSXCommandOnDone, { text, forModel }: Answer): null {
  onDone(text, {
    display: 'system',
    ...(forModel && { metaMessages: [wrapInSystemReminder(forModel)] }),
  })
  return null
}

function switchTo(
  mode: LearnMode,
  { readFileState }: LocalJSXCommandContext,
): Answer {
  const was = isLearning()
  const { error } = updateSettingsForSource('userSettings', {
    learnAcrossProjects: mode,
  })
  clearMemoryFileCaches()
  if (error) return { text: `Nothing was changed: ${errorMessage(error)}` }
  if (learnMode() !== mode) {
    return {
      text: 'Saved in your settings. But other settings decide this here: those of your organization, or of the command line.',
    }
  }
  const path = getLearnedPath()
  // What another window saves there is no news any more.
  if (mode === 'off') readFileState.delete(path)
  return {
    text: MODES[mode],
    ...(isLearning() !== was && {
      forModel: was
        ? `The user switched off saving for all projects (/learn off). ${path} no longer applies: do not go by it, and do not write to it.`
        : `The user switched on saving for all projects (/learn ${mode}). This belongs to your instructions from now on:\n\nContents of ${path}:\n\n${learnedForOpening()?.content}`,
    }),
  }
}

const quoted = (lines: string[]): string =>
  lines.map(line => `"${sentenceOf(line)}"`).join(', ')

function save(
  sentence: string,
  { readFileState }: LocalJSXCommandContext,
): Answer {
  const plan = planLearned({ content: sentence })
  if ('problem' in plan) return { text: `Nothing was saved. ${plan.problem}` }
  if (plan.added.length === 0) {
    return { text: `Already there: ${quoted(plan.known)}` }
  }
  saveLearned(plan)
  renewKnownList(readFileState, getLearnedPath(), plan.before, plan.after)
  const lines = quoted(plan.added)
  return learnMode() === 'off'
    ? {
        text: `Saved: ${lines}. It is not used as long as /learn is off.`,
      }
    : {
        text: `Saved for all projects: ${lines}`,
        forModel: `The user saved this for all projects with /learn. It holds from now on: ${lines}`,
      }
}

function undo({ readFileState }: LocalJSXCommandContext): Answer {
  const undone = undoLearned()
  if (!undone) return { text: 'There is nothing to take back.' }
  const { added, removed, before, after } = undone
  renewKnownList(readFileState, getLearnedPath(), before, after)
  const text = [
    ...(removed.length > 0 ? [`Gone again: ${quoted(removed)}.`] : []),
    ...(added.length > 0 ? [`There again: ${quoted(added)}.`] : []),
  ].join(' ')
  if (!text) {
    return { text: 'Nothing was changed: these lines were edited since.' }
  }
  return {
    text,
    ...(learnMode() !== 'off' && {
      forModel: `The user took back the last change of what holds in all projects (/learn undo). ${text}`,
    }),
  }
}

function openFile(): Answer {
  const path = getLearnedPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '', { flag: 'a' })
  editFileInEditor(path)
  return { text: `Opened ${getRelativeMemoryPath(path)}` }
}

const failed = (error: unknown): Answer => ({
  text: `${getLearnedPath()}: ${errorMessage(error)}`,
})

function answer(onDone: LocalJSXCommandOnDone, act: () => Answer): null {
  let result: Answer
  try {
    result = act()
  } catch (error) {
    result = failed(error)
  }
  return finish(onDone, result)
}

/** Also in /memory. */
export function learnMenu(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): React.ReactNode {
  if (!isAutoMemoryEnabled()) return finish(onDone, { text: NO_MEMORY })
  let learned: Learned
  try {
    learned = readLearned()
  } catch (error) {
    return finish(onDone, failed(error))
  }
  return (
    <LearnMenu
      learned={learned}
      mode={learnMode()}
      onCancel={() => finish(onDone, { text: 'Nothing was changed.' })}
      onChoose={choice =>
        answer(onDone, () =>
          choice === 'undo'
            ? undo(context)
            : choice === 'open'
              ? openFile()
              : switchTo(choice, context),
        )
      }
    />
  )
}

type Choice = LearnMode | 'undo' | 'open'

function LearnMenu({
  learned: { lines, left, bytes },
  mode,
  onChoose,
  onCancel,
}: {
  learned: Learned
  mode: LearnMode | undefined
  onChoose: (choice: Choice) => void
  onCancel: () => void
}): React.ReactNode {
  const { rows } = useModalOrTerminalSize(useTerminalSize())
  const shown = lines.slice(-Math.max(3, rows - OTHER_ROWS))
  const hidden = lines.length - shown.length
  return (
    <Dialog title="What holds in all your projects" color="remember" onCancel={onCancel}>
      <Box flexDirection="column" gap={1}>
        <Text>{mode ? MODES[mode] : NOT_CHOSEN}</Text>
        {lines.length > 0 && (
          <Box flexDirection="column">
            {hidden > 0 && <Text dimColor>{hidden} more in the file</Text>}
            {shown.map((line, i) => (
              <Text key={i} wrap="truncate">
                {line}
              </Text>
            ))}
          </Box>
        )}
        <Text dimColor>
          {lines.length === 0
            ? 'There is no sentence yet.'
            : `About ${Math.ceil(bytes / BYTES_PER_TOKEN)} of ${MAX_LEARNED_BYTES / BYTES_PER_TOKEN} tokens.${left > 0 ? ` The file is too long: its first ${left} lines are not used.` : ''}`}{' '}
          /learn and a sentence adds one.
        </Text>
        <Select
          options={[
            { label: 'On: save by itself, and show each line', value: 'on' },
            { label: 'Ask: ask before a line is saved', value: 'ask' },
            { label: 'Off', value: 'off' },
            { label: 'Take back the last change', value: 'undo' },
            { label: 'Open the file', value: 'open' },
          ]}
          defaultValue={mode ?? 'off'}
          defaultFocusValue={mode ?? 'off'}
          onCancel={onCancel}
          onChange={(value: string) => onChoose(value as Choice)}
        />
      </Box>
    </Dialog>
  )
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const wish = args.trim()
  const word = wish.toLowerCase()
  if (!wish) return learnMenu(onDone, context)
  if (!isAutoMemoryEnabled()) return finish(onDone, { text: NO_MEMORY })
  return answer(onDone, () => {
    if (word === 'on' || word === 'ask' || word === 'off') {
      return switchTo(word, context)
    }
    if (word === 'undo') return undo(context)
    // A word of another command, not a sentence. Some languages use no spaces.
    if (/^[a-z-]+$/.test(word)) {
      return {
        text: `"${wish}" is no sentence. Use /learn on, ask, off or undo, or write a whole sentence after /learn.`,
      }
    }
    return save(wish, context)
  })
}

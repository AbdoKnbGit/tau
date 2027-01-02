import { join } from 'path'
import * as React from 'react'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { getProjectRoot } from '../../bootstrap/state.js'
import { Select } from '../../components/CustomSelect/select.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Spinner } from '../../components/Spinner.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import wrapText from '../../ink/wrap-text.js'
import { Box, Text, useInput, useStdin } from '../../ink.js'
import {
  type ChangeMade,
  changeNotes,
  type ListChange,
  type NotesChanged,
  undoNoteChanges,
} from '../../memdir/changeNotes.js'
import {
  type Ask,
  findNoteChanges,
  mostRead,
  type NoteChange,
  type NoteSearch,
  notesListFill,
  readNotes,
  type SearchProgress,
} from '../../memdir/cleanUpNotes.js'
import { getLearnedPath, learnedLines } from '../../memdir/learned.js'
import { cut, ENTRYPOINT_NAME, oneLine } from '../../memdir/memoryIndex.js'
import { getAutoMemPath, isAutoMemoryEnabled } from '../../memdir/paths.js'
import { renewKnownList } from '../../memdir/updateMemoryIndex.js'
import { queryWithModel } from '../../services/api/claude.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { getContextWindowForModel } from '../../utils/context.js'
import { errorMessage } from '../../utils/errors.js'
import { formatFileSize, formatTokens } from '../../utils/format.js'
import { findGitRoot } from '../../utils/git.js'
import { extractTextContent, wrapInSystemReminder } from '../../utils/messages.js'
import { isLocalContextProvider } from '../../utils/model/localModelContext.js'
import { renderModelName } from '../../utils/model/model.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { capitalize, plural } from '../../utils/stringUtils.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'

const TITLE = 'Clean up old notes'
/** Lines of the window around what changes and the text of a note, and one to spare. */
const OTHER_ROWS = 13
/** Columns of the window's edges, and those of the bar beside the text of a note. */
const EDGES = 4
const BAR = 2

type Search = (
  signal: AbortSignal,
  onProgress: (progress: SearchProgress) => void,
) => Promise<NoteSearch>

const amount = (number: number, word: string): string =>
  `${number} ${plural(number, word)}`
const numberOfNotes = (changes: readonly ChangeMade[]): number =>
  changes.reduce((sum, { gone }) => sum + gone.length, 0)
const sizeOf = (notes: NoteChange['notes']): string =>
  formatFileSize(notes.reduce((sum, { size }) => sum + size, 0))

/** `/memory clean` */
export async function cleanUpNotes(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): Promise<React.ReactNode> {
  const say = (text: string) => onDone(text, { display: 'system' })
  if (!isAutoMemoryEnabled()) {
    say('Auto-memory is off. /memory turns it on.')
    return null
  }
  const memoryDir = getAutoMemPath()
  const notes = await readNotes(memoryDir)
  if (notes.length < 2) {
    say('There are not enough notes to clean up yet.')
    return null
  }

  const model = context.options.mainLoopModel
  const learned = learnedLines()
  const search: Search = (signal, onProgress) => {
    // Beside the conversation, as for /report: nothing of it is added to the
    // conversation or changes what the provider has cached of it.
    const ask: Ask = async (rules, question) => {
      const answer = await queryWithModel({
        systemPrompt: asSystemPrompt([rules]),
        userPrompt: question,
        signal,
        options: {
          model,
          querySource: 'report',
          agents: [],
          isNonInteractiveSession: true,
          hasAppendSystemPrompt: false,
          mcpTools: [],
          skipCacheWrite: true,
        },
      })
      const text = extractTextContent(answer.message.content, '\n').trim()
      if (answer.isApiErrorMessage) throw new Error(text)
      return text
    }
    return findNoteChanges(notes, {
      ask,
      window: getContextWindowForModel(model),
      atOnce: isLocalContextProvider(getAPIProvider(), model) ? 1 : 3,
      root: findGitRoot(getProjectRoot()) ?? getProjectRoot(),
      learned,
      signal,
      onProgress,
    })
  }

  let isFinished = false
  const finish = (accepted: NoteChange[], found?: NoteSearch): void => {
    if (isFinished) return
    isFinished = true
    const rest = found ? describeRest(found, model) : []
    if (accepted.length === 0) {
      const nothing =
        found && found.changes.length === 0 && found.failures.length === 0
          ? 'Nothing was changed: the notes are fine as they are.'
          : 'Nothing was changed.'
      say([nothing, ...rest].join(' '))
      return
    }
    try {
      const changed = changeNotes(memoryDir, accepted)
      renewLists(context, memoryDir, changed)
      onDone([...describeChanges(changed, memoryDir), ...rest].join(' '), {
        display: 'system',
        ...(changed.made.length > 0 && {
          metaMessages: [tellConversation(memoryDir, changed.made)],
        }),
      })
    } catch (error) {
      say(
        `Nothing was changed, because the old notes could not be saved first: ${errorMessage(error)}`,
      )
    }
  }
  return (
    <CleanUpNotes
      count={notes.length}
      fill={notesListFill(memoryDir)}
      reads={mostRead(notes)}
      model={renderModelName(model)}
      canMove={learned !== undefined}
      search={search}
      onFinish={finish}
    />
  )
}

/** `/memory undo` */
export function undoCleanUp(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): null {
  const memoryDir = getAutoMemPath()
  let text: string
  const metaMessages: string[] = []
  try {
    const undone = undoNoteChanges(memoryDir)
    if (!undone) {
      text = 'There is no clean-up of notes to take back.'
    } else {
      const { back, out, kept, learned } = undone
      renewLists(context, memoryDir, undone)
      text =
        back.length + out.length === 0
          ? 'Nothing was changed.'
          : `${capitalize(
              [
                back.length > 0 &&
                  `${amount(back.length, 'note')} ${back.length === 1 ? 'is' : 'are'} back as before`,
                out.length > 0 &&
                  `${amount(out.length, 'joined note')} ${out.length === 1 ? 'is' : 'are'} gone again`,
              ]
                .filter(Boolean)
                .join(', '),
            )}.`
      if (kept.length > 0) {
        text += ` Left as they are, because they were changed since or are in use: ${kept.join(', ')}.`
      }
      if (back.length + out.length > 0) {
        metaMessages.push(
          wrapInSystemReminder(
            [
              `The user took the last clean-up of the notes in ${memoryDir} back with /memory undo. ${ENTRYPOINT_NAME} is up to date.`,
              ...(back.length > 0 ? [`There again: ${back.join(', ')}`] : []),
              ...(out.length > 0 ? [`Gone: ${out.join(', ')}`] : []),
              ...(learned && learned.before !== learned.after
                ? [`What had gone to ${getLearnedPath()} from these notes is no longer there.`]
                : []),
            ].join('\n'),
          ),
        )
      }
    }
  } catch (error) {
    text = `The clean-up could not be taken back: ${errorMessage(error)}`
  }
  onDone(text, { display: 'system', metaMessages })
  return null
}

/** The conversation is told of the change, so the lists are not news to it. */
function renewLists(
  { readFileState }: LocalJSXCommandContext,
  memoryDir: string,
  { list, learned }: { list: ListChange; learned?: ListChange },
): void {
  for (const [path, change] of [
    [join(memoryDir, ENTRYPOINT_NAME), list],
    [getLearnedPath(), learned],
  ] as const) {
    if (!change || change.before === change.after) continue
    renewKnownList(readFileState, path, change.before, change.after)
  }
}

function tellConversation(memoryDir: string, made: ChangeMade[]): string {
  return wrapInSystemReminder(
    [
      `The user tidied the notes in ${memoryDir} with /memory clean. ${ENTRYPOINT_NAME} is up to date.`,
      ...made.map(({ gone, joined, forAll }) =>
        joined
          ? `- ${joined.file} takes the place of ${gone.join(', ')}`
          : forAll
            ? `- holds in all projects, so it is in ${getLearnedPath()} now and no longer in ${gone.join(', ')}: ${forAll}`
            : `- removed: ${gone.join(', ')}`,
      ),
    ].join('\n'),
  )
}

function describeChanges(
  { made, left }: NotesChanged,
  memoryDir: string,
): string[] {
  const joins = made.filter(({ joined }) => joined)
  const moves = made.filter(({ forAll }) => forAll)
  const removals = made.filter(({ joined, forAll }) => !joined && !forAll)
  const fill = notesListFill(memoryDir)
  return [
    ...(made.length > 0
      ? [
          `${capitalize(
            [
              joins.length > 0 &&
                `joined ${amount(numberOfNotes(joins), 'note')} into ${joins.length}`,
              moves.length > 0 &&
                `moved ${amount(numberOfNotes(moves), 'note')} to what holds in all your projects`,
              removals.length > 0 &&
                `removed ${amount(numberOfNotes(removals), 'note')}`,
            ]
              .filter(Boolean)
              .join(', ')
              .replace(/, (?=[^,]*$)/, ' and '),
          )}.`,
          ...(fill === undefined
            ? []
            : [`The list of notes is ${percent(fill)} full now.`]),
          '/memory undo takes this back.',
        ]
      : []),
    ...(left.length > 0
      ? [
          `${amount(left.length, 'change')} could not be made completely: a note was changed meanwhile, or is in use.`,
        ]
      : []),
  ]
}

function describeRest(
  { failures, left, tooLarge }: NoteSearch,
  model: string,
): string[] {
  return [
    ...(failures.length > 0
      ? [
          `Not all notes could be checked: ${cut(oneLine(failures[0]), 300)}`,
        ]
      : []),
    ...(tooLarge > 0
      ? [
          `${amount(tooLarge, 'note')} ${tooLarge === 1 ? 'is' : 'are'} too large for ${renderModelName(model)}.`,
        ]
      : []),
    ...(left > 0
      ? [
          `${amount(left, 'more note')} could be worth a look: run /memory clean again.`,
        ]
      : []),
  ]
}

const percent = (share: number): string => `${Math.round(share * 100)}%`

type CleanUpProps = {
  count: number
  fill: number | undefined
  reads: number
  model: string
  /** Also to what holds in all projects. */
  canMove: boolean
  search: Search
  onFinish: (accepted: NoteChange[], found?: NoteSearch) => void
}

function CleanUpNotes({
  count,
  fill,
  reads,
  model,
  canMove,
  search,
  onFinish,
}: CleanUpProps): React.ReactNode {
  const [isSearching, setIsSearching] = useState(false)
  const [found, setFound] = useState<NoteSearch>()
  if (found) {
    return (
      <Review
        changes={found.changes}
        onFinish={accepted => onFinish(accepted, found)}
      />
    )
  }
  if (isSearching) {
    return (
      <Searching
        count={count}
        search={search}
        onFound={result =>
          result.changes.length > 0 ? setFound(result) : onFinish([], result)
        }
        onCancel={() => onFinish([])}
      />
    )
  }
  return (
    <Dialog title={TITLE} color="remember" onCancel={() => onFinish([])}>
      <Box flexDirection="column" gap={1}>
        <Text>
          There are {count} notes
          {fill === undefined ? '' : `, and their list is ${percent(fill)} full`}
          . {model} looks for notes that it can join into one
          {canMove ? ', move to what holds in all your projects,' : ''} or remove.
          For that it reads up to {formatTokens(reads)} tokens, beside this
          conversation.
        </Text>
        <Text>
          You see every change first and say yes or no. /memory undo takes them
          back later.
        </Text>
        <Select
          options={[
            { label: 'Look for changes', value: 'look' },
            { label: 'Cancel', value: 'cancel' },
          ]}
          onCancel={() => onFinish([])}
          onChange={(value: string) => {
            if (value === 'look') setIsSearching(true)
            else onFinish([])
          }}
        />
      </Box>
    </Dialog>
  )
}

function Searching({
  count,
  search,
  onFound,
  onCancel,
}: {
  count: number
  search: Search
  onFound: (found: NoteSearch) => void
  onCancel: () => void
}): React.ReactNode {
  const [progress, setProgress] = useState<SearchProgress>()
  useEffect(() => {
    const controller = new AbortController()
    void search(controller.signal, setProgress).then(found => {
      if (!controller.signal.aborted) onFound(found)
    })
    return () => controller.abort()
    // One search for one window.
  }, [])
  return (
    <Dialog
      title={TITLE}
      color="remember"
      onCancel={onCancel}
      closeOnInterrupt
      inputGuide={() => 'Esc to cancel'}
    >
      <Box>
        <Spinner />
        <Text>
          {progress
            ? `Reading the notes: ${progress.done} of ${amount(progress.parts, 'part')} done, ${amount(progress.changes, 'change')} found`
            : `Choosing which of ${count} notes to read`}
        </Text>
      </Box>
    </Dialog>
  )
}

/** One change after the other. Nothing is made before the last answer. */
function Review({
  changes,
  onFinish,
}: {
  changes: NoteChange[]
  onFinish: (accepted: NoteChange[]) => void
}): React.ReactNode {
  const [at, setAt] = useState(0)
  const [accepted, setAccepted] = useState<NoteChange[]>([])
  const [isStopping, setIsStopping] = useState(false)
  const { internal_ignoreEarlyKeys } = useStdin()
  // A key pressed before anyone can have seen the next change does not answer it.
  useLayoutEffect(() => {
    internal_ignoreEarlyKeys()
  }, [at, isStopping, internal_ignoreEarlyKeys])

  const stop = (): void => {
    if (isStopping || accepted.length === 0) onFinish([])
    else setIsStopping(true)
  }
  const exitState = useExitOnCtrlCDWithKeybindings(undefined, () => {
    stop()
    return true
  })
  const guide = (keys: string) => () =>
    exitState.pending ? `Press ${exitState.keyName} again to exit` : keys

  if (isStopping) {
    return (
      <Dialog
        title={TITLE}
        color="remember"
        onCancel={stop}
        isCancelActive={false}
        inputGuide={guide('Enter to confirm · Esc to change nothing')}
      >
        <Box flexDirection="column" gap={1}>
          <Text>You said yes to {amount(accepted.length, 'change')} so far.</Text>
          <Select
            options={[
              {
                label: `Make ${accepted.length === 1 ? 'this change' : 'these changes'}`,
                value: 'make',
              },
              { label: 'Change nothing', value: 'nothing' },
            ]}
            onCancel={stop}
            onChange={(value: string) =>
              onFinish(value === 'make' ? accepted : [])
            }
          />
        </Box>
      </Dialog>
    )
  }

  const change = changes[at]!
  const after = changes.length - at - 1
  const answer = (value: string): void => {
    const now =
      value === 'no'
        ? accepted
        : [...accepted, ...(value === 'all' ? changes.slice(at) : [change])]
    if (value === 'all' || after === 0) {
      onFinish(now)
    } else {
      setAccepted(now)
      setAt(at + 1)
    }
  }
  const those = change.notes.length === 1 ? 'it' : 'them'
  return (
    <Dialog
      title={`Change ${at + 1} of ${changes.length}`}
      color="remember"
      onCancel={stop}
      isCancelActive={false}
      inputGuide={guide('Enter to answer · ←/→ page · Tab next note · Esc to stop')}
    >
      <Box key={at} flexDirection="column" gap={1}>
        <ChangeText change={change} />
        <Select
          options={[
            {
              label: `Yes, ${change.joined ? 'join' : change.forAll ? 'move' : 'remove'} ${those}`,
              value: 'yes',
            },
            { label: `No, keep ${those}`, value: 'no' },
            ...(after > 0
              ? [{ label: `Yes to this and the ${after} after it`, value: 'all' }]
              : []),
          ]}
          onCancel={stop}
          onChange={answer}
        />
      </Box>
    </Dialog>
  )
}

type Page = { title: string; text: string; lines: number; isFirst: boolean }

/** What changes, and below it the new note and the old ones, page by page. */
function ChangeText({ change }: { change: NoteChange }): React.ReactNode {
  const { notes, joined, forAll, reason } = change
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())
  const width = Math.max(20, columns - EDGES - BAR)
  const what = joined
    ? `Join ${notes.length} notes into one: ${sizeOf(notes)} become ${formatFileSize(Buffer.byteLength(joined.text))}`
    : forAll
      ? `Move ${amount(notes.length, 'note')} (${sizeOf(notes)}) to what holds in all your projects: ${forAll}`
      : `Remove ${amount(notes.length, 'note')} (${sizeOf(notes)}): ${cut(reason!, 300)}`
  const whatRows =
    wrapText(what, width, 'wrap').split('\n').length +
    (notes.length > 1 ? 1 : 0)
  const height = Math.max(4, rows - OTHER_ROWS - whatRows)
  const pages = useMemo(
    () => pagesOf(change, width, height),
    [change, width, height],
  )
  const [wanted, setWanted] = useState(0)
  // A larger terminal has fewer pages.
  const at = Math.min(wanted, pages.length - 1)
  const page = pages[at]!

  useInput((_input, key) => {
    if (key.rightArrow) setWanted(Math.min(at + 1, pages.length - 1))
    else if (key.leftArrow) setWanted(Math.max(at - 1, 0))
    else if (key.tab) {
      const next = pages.findIndex(({ isFirst }, i) => isFirst && i > at)
      setWanted(Math.max(next, 0))
    }
  })

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text>{what}</Text>
        {notes.length > 1 && (
          <Text dimColor wrap="truncate">
            {notes.map(({ file }) => file).join(', ')}
          </Text>
        )}
      </Box>
      <Box flexDirection="column">
        <Text bold>{page.title}</Text>
        <Box
          height={Math.max(...pages.map(({ lines }) => lines))}
          flexShrink={0}
          borderStyle="single"
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderDimColor
          paddingLeft={1}
        >
          <Text>{page.text}</Text>
        </Box>
      </Box>
    </Box>
  )
}

function pagesOf(
  { notes, joined }: NoteChange,
  width: number,
  height: number,
): Page[] {
  const texts = [
    ...(joined ? [{ title: `New note: ${joined.file}`, text: joined.text }] : []),
    ...notes.map(({ file, text }, i) => ({
      title: `${joined ? 'Old note' : 'Note'}${notes.length > 1 ? ` ${i + 1} of ${notes.length}` : ''}: ${file}`,
      text,
    })),
  ]
  return texts.flatMap(({ title, text }) => {
    const plain = text
      .replaceAll('\t', '    ')
      .replace(/[^\P{Cc}\n]/gu, '')
      .trim()
    const lines = plain.split('\n').flatMap(line =>
      wrapText(line, width, 'wrap')
        .split('\n')
        .map((part, i) => (i === 0 ? part : part.trimStart())),
    )
    const count = Math.ceil(lines.length / height)
    return Array.from({ length: count }, (_, i) => {
      const shown = lines.slice(i * height, (i + 1) * height)
      return {
        title: count > 1 ? `${title}, page ${i + 1} of ${count}` : title,
        text: shown.join('\n'),
        lines: shown.length,
        isFirst: i === 0,
      }
    })
  })
}

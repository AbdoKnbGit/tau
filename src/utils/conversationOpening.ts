import { structuredPatch } from 'diff'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

import {
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
  getSystemPromptSectionCache,
  isSessionPersistenceDisabled,
} from '../bootstrap/state.js'
import { BASH_TOOL_NAME } from '../tools/BashTool/toolName.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'
import { getProjectDir } from './sessionStoragePortable.js'
import { getSettings_DEPRECATED } from './settings/settings.js'
import { getToolSchemaCache } from './toolSchemaCache.js'

// What a conversation opens with: the git status, the instruction and memory
// files and the date (context.ts), and the environment section of the system
// prompt (constants/prompts.ts).
//
// It sits in front of the history, so a provider's prompt cache holds only as
// long as it stays the same. A running conversation reads it once. One that is
// opened again (--continue, --resume, /resume) would read it anew, and a single
// edited file or commit since then would lose the cache of the whole history.
//
// So the opening that was last sent is kept in <project>/<session>/opening.json
// next to the transcript, and used again when the conversation is opened again.
// The next message then tells the model what has changed in the meantime
// (attachments.ts), at the end of the history, where it costs only itself.

export const OPENING_FILE_NAME = 'opening.json'

type Context = { [k: string]: string }
type Opening = {
  cwd: string
  claudeMd?: string
  currentDate?: string
  gitStatus?: string
  // The model of the requests. The other two are written once and go on naming
  // the model they were written for, also after /model.
  model?: string
  environment?: { [section: string]: string }
  commitModel?: string
}

// The opening to use again: `user` and `system` until each was taken once,
// `prompt` for as long as the conversation goes on.
let held: { user?: Opening; system?: Opening; prompt?: Opening } = {}
let openedAgain = false
// The model the Bash tool's text names. Tool texts are kept for the process.
let commitModel: string | undefined
// Context with the values of the opening -> the same context read now.
const currentOf = new WeakMap<Context, Context>()
let lastSaved = ''

function openingPath(transcriptPath?: string): string {
  const session = transcriptPath
    ? transcriptPath.replace(/\.jsonl$/, '')
    : join(
        getSessionProjectDir() ?? getProjectDir(getOriginalCwd()),
        getSessionId(),
      )
  return join(session, OPENING_FILE_NAME)
}

const isEnvironment = (section: string) => section.startsWith('env_info')

/** Called by the main loop with what its requests are about to open with. */
export function saveOpening(
  systemPrompt: readonly string[],
  userContext: Context,
  systemContext: Context,
  model: string,
): void {
  const sections = [
    // Those of the last request: an automatic compaction clears the cache, but
    // the turn goes on with the same prompt.
    ...Object.entries(held.prompt?.environment ?? {}),
    ...getSystemPromptSectionCache(),
  ]
  const opening: Opening = {
    cwd: getOriginalCwd(),
    claudeMd: userContext.claudeMd,
    currentDate: userContext.currentDate,
    gitStatus: systemContext.gitStatus,
    model,
    // None in a prompt of the user's own or of an agent.
    environment: Object.fromEntries(
      sections.filter(
        (entry): entry is [string, string] =>
          isEnvironment(entry[0]) && systemPrompt.includes(entry[1]!),
      ),
    ),
    commitModel: commitModel ?? commitModelFor(model),
  }
  held.prompt = opening
  // The same conditions as for the transcript.
  if (
    (process.env.NODE_ENV === 'test' &&
      !isEnvTruthy(process.env.TEST_ENABLE_SESSION_PERSISTENCE)) ||
    isSessionPersistenceDisabled() ||
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY) ||
    getSettings_DEPRECATED()?.cleanupPeriodDays === 0
  ) {
    return
  }
  const path = openingPath()
  const text = JSON.stringify(opening)
  if (path + text === lastSaved) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 })
    lastSaved = path + text
  } catch (error) {
    // Without it the next restart reads everything anew; the turn goes on.
    logForDebugging(`Could not save ${path}: ${error}`)
  }
}

function readOpening(transcriptPath?: string): Opening | undefined {
  try {
    const saved = JSON.parse(readFileSync(openingPath(transcriptPath), 'utf8'))
    const { environment, ...texts } = saved
    return [...Object.values(texts), ...Object.values(environment ?? {})].every(
      text => typeof text === 'string',
    )
      ? saved
      : undefined
  } catch {
    return undefined
  }
}

/** Takes up the opening of the conversation that is being opened again. */
export function holdOpening(transcriptPath?: string): void {
  const opening = readOpening(transcriptPath)
  // In another folder the prompt differs anyway.
  held =
    opening?.cwd === getOriginalCwd()
      ? { user: opening, system: opening, prompt: opening }
      : {}
  openedAgain = true
  // What this process has written so far may be for another conversation.
  const sections = getSystemPromptSectionCache()
  for (const section of [...sections.keys()].filter(isEnvironment)) {
    sections.delete(section)
  }
  if (commitModel && held.prompt?.commitModel !== commitModel) {
    commitModel = undefined
    getToolSchemaCache().delete(BASH_TOOL_NAME)
  }
}

export function forgetOpening(): void {
  held = {}
  openedAgain = false
}

/** Whether this conversation was started earlier and opened again. */
export function wasOpenedAgain(): boolean {
  return openedAgain
}

/**
 * The opening for the first read after the conversation was opened again. A
 * later one (after a compaction) gets none, and so reads what is current, as
 * in every conversation. Take it before the read waits for anything: a read
 * that began before the conversation was opened again is not meant to use it.
 */
export function takeOpening(part: 'user' | 'system'): Opening | undefined {
  const opening = held[part]
  held[part] = undefined
  return opening
}

/** Whether the model cannot be told what has changed. */
function remindersOff(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS) ||
    isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)
  )
}

function keep(kept: Context, current: Context): Context {
  if (
    kept.claudeMd === current.claudeMd &&
    kept.currentDate === current.currentDate &&
    kept.gitStatus === current.gitStatus
  ) {
    return current
  }
  currentOf.set(kept, current)
  return kept
}

/** The instructions and date of the opening, if there is one. */
export function keepUserContext(
  opening: Opening | undefined,
  current: Context,
): Context {
  if (!opening?.currentDate || remindersOff()) return current
  return keep(
    {
      ...(opening.claudeMd && { claudeMd: opening.claudeMd }),
      currentDate: opening.currentDate,
    },
    current,
  )
}

/** The git status of the opening, or none if it became a repository since. */
export function keepSystemContext(
  opening: Opening | undefined,
  current: Context,
): Context {
  if (!opening || !current.gitStatus) return current
  const { gitStatus: _gitStatus, ...others } = current
  return keep(
    {
      ...(opening.gitStatus && { gitStatus: opening.gitStatus }),
      ...others,
    },
    current,
  )
}

/**
 * What a context holds now. It differs from the context itself only while a
 * conversation that was opened again keeps its earlier opening.
 */
export function currentContext(context: Context): Context {
  return currentOf.get(context) ?? context
}

/** The changed lines, each group under the file it belongs to. */
function changedLines(before: string, now: string): string | undefined {
  const patch = structuredPatch('', '', `${before}\n`, `${now}\n`, '', '', {
    context: 1,
    timeout: 2_000,
  })
  if (!patch) return undefined
  const lines = now.split('\n')
  const isFile = (line: string | undefined) =>
    line !== undefined && /^Contents of .+:$/.test(line)
  let lastFile: string | undefined
  return patch.hunks
    .map(hunk => {
      let at = Math.min(hunk.newStart, lines.length) - 1
      while (at >= 0 && !isFile(lines[at])) at--
      const file = lines[at]
      const heading = file !== undefined && file !== lastFile ? `${file}\n` : ''
      lastFile = file
      return heading + hunk.lines.join('\n')
    })
    .join('\n\n')
}

/**
 * The environment section the conversation goes on with. Another model has no
 * cache to keep, and reads what is current.
 */
export function keptEnvironment(
  section: string,
  model: string,
): string | undefined {
  const { prompt } = held
  return prompt?.model === model &&
    prompt.cwd === getOriginalCwd() &&
    !remindersOff()
    ? prompt.environment?.[section]
    : undefined
}

function commitModelFor(model: string): string {
  const { prompt } = held
  return prompt?.model === model ? (prompt.commitModel ?? model) : model
}

/** The model to name in the Bash tool's text, which is about to be written. */
export function keepCommitModel(model: string): string {
  commitModel = commitModelFor(model)
  return commitModel
}

type Told = { claudeMd?: string; gitStatus?: string; environment?: string }

/** What the model is told when the opening it knows is no longer current. */
export function describeOpeningChange(before: Told, now: Told): string {
  const parts = [
    "Some of what this conversation opened with has changed since. Go by the following where it differs from the start of the conversation. Don't mention it to the user unless it matters for the task.",
  ]
  if (now.environment !== undefined) {
    const lines = changedLines(before.environment ?? '', now.environment)
    parts.push(
      `Changed lines of the environment ("-" no longer applies, "+" is new):\n\n${lines ?? now.environment}`,
    )
  }
  if (now.gitStatus !== undefined) {
    const known = new Set(before.gitStatus?.split('\n\n'))
    const changed = now.gitStatus
      .split('\n\n')
      .slice(1) // the words that call it a snapshot of the start
      .filter(part => !known.has(part))
    parts.push(`Git status now, as far as it differs:\n\n${changed.join('\n\n')}`)
  }
  if (now.claudeMd !== undefined) {
    const lines = changedLines(before.claudeMd ?? '', now.claudeMd)
    parts.push(
      !now.claudeMd
        ? 'The instruction and memory files are gone; what they said no longer applies.'
        : lines && lines.length < now.claudeMd.length
          ? `Changed lines in the instruction and memory files ("-" no longer applies, "+" is new):\n\n${lines}`
          : `The instruction and memory files now read as follows, in place of the earlier ones:\n\n${now.claudeMd}`,
    )
  }
  return parts.join('\n\n')
}

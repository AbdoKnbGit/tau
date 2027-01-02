/**
 * What Write and Edit do with the file of `/learn`, in place of their own code:
 * check a call, ask the user if they want to be asked, save.
 */
import { existsSync } from 'fs'
import { homedir } from 'os'
import { getIsInteractive } from '../bootstrap/state.js'
import type { ToolUseContext, ValidationResult } from '../Tool.js'
import { getMemoryFiles } from '../utils/claudemd.js'
import { getDisplayPath } from '../utils/file.js'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { expandPath } from '../utils/path.js'
import { matchingRuleForInput } from '../utils/permissions/filesystem.js'
import type { PermissionDecision } from '../utils/permissions/PermissionResult.js'
import {
  changesNothing,
  getLearnedPath,
  isLearnedFile,
  isLearning,
  type LearnedPlan,
  type LearnedProblem,
  learnMode,
  linesLike,
  planLearned,
  saveLearned,
  sentenceOf,
} from './learned.js'
import { noteType } from './memoryIndex.js'
import { isAutoMemPath } from './paths.js'
import { renewKnownList } from './updateMemoryIndex.js'

type Call = { file_path: string } & Parameters<typeof planLearned>[0]

/** What was saved: sentences for the window, a text for the model. */
export type LearnedResult = {
  added: string[]
  removed: string[]
  /** Lines like it that are there already. Nothing is saved then. */
  similar?: string[]
  message: string
}

const refuse = (message: string): ValidationResult => ({
  result: false,
  message,
  errorCode: 0,
})
const WHICH_TOOL =
  'For this file Write only adds lines, and Edit changes or removes them.'
const explain = ({ problem, list }: LearnedProblem): string =>
  [
    `${problem} ${WHICH_TOOL}`,
    ...(list === undefined ? [] : [`It says now:\n${list.trim() || '(nothing)'}`]),
  ].join('\n\n')

/** What the model was asked about since the last message of the user. */
let asked: { turn?: string; about: string[] } = { about: [] }
const askedIn = (turn?: string): string[] =>
  asked.turn === turn ? asked.about : []
function askedNow(about: string[], turn?: string): void {
  asked = { turn, about: [...askedIn(turn), ...about] }
}

const ABOUT_THE_USER = 'Who the user is holds in all projects'
export const isAboutTheUser = (refusal: string): boolean =>
  refusal.startsWith(ABOUT_THE_USER)
/** The user does not want it in the list, so no memory is sent there now. */
export const keepFromList = (turn?: string): void =>
  askedNow([ABOUT_THE_USER], turn)

/**
 * A new memory of the type user belongs into the list: in the memories only
 * one project would know it. Sent once more, it holds only there.
 */
function validateMemory(
  input: Call,
  { agentId, queryTracking }: ToolUseContext,
): ValidationResult | undefined {
  const turn = queryTracking?.chainId
  const path = expandPath(input.file_path)
  if (
    agentId ||
    !('content' in input) ||
    !isAutoMemPath(path) ||
    !isLearning() ||
    !getIsInteractive() ||
    noteType(parseFrontmatter(input.content).frontmatter) !== 'user' ||
    existsSync(path) ||
    askedIn(turn).includes(ABOUT_THE_USER)
  ) {
    return undefined
  }
  keepFromList(turn)
  return refuse(
    `${ABOUT_THE_USER}, so it is no memory of this project. Write it to ${getLearnedPath()}, one short sentence, unless it is there already. If it holds only in this project, send the same call once more.`,
  )
}

/** Undefined for any other file, unless it is a memory that belongs here. */
export function validateLearned(
  input: Call,
  context: ToolUseContext,
): ValidationResult | undefined {
  if (!isLearnedFile(input.file_path)) return validateMemory(input, context)
  if (context.agentId) {
    return refuse(
      'Only the main conversation saves what holds in all projects. Say it in your answer instead.',
    )
  }
  if (!isLearning()) {
    return refuse(
      'Saving for all projects is switched off. If it matters in this project, save it as a memory. The user can switch it on with /learn.',
    )
  }
  const plan = planLearned(input)
  return 'problem' in plan ? refuse(explain(plan)) : { result: true }
}

/** The same text for every spelling of a path in a command. */
const asPlain = (text: string): string =>
  text
    .replace(/["'`]/g, '')
    .replace(/\\+/g, '/')
    .replace(
      /(?<![^\s=>])(?:~|\$\{?HOME\}?|\$env:(?:HOME|USERPROFILE)|%USERPROFILE%)(?=\/)/gi,
      () => homedir().replace(/\\/g, '/'),
    )
    .replace(/(?<![^\s=>])\/([a-z])(?=\/)/gi, '$1:')
    .toLowerCase()
const WRITES_TO_NEXT =
  />\s*$|\b(?:tee|sed\b[^|;&\n]*\s-i|add-content|set-content|out-file)\b[^|;&\n]*$/

/** What a shell writes there goes around the check, the question and the undo. */
export function validateLearnedInShell(
  command: string,
): ValidationResult | undefined {
  if (!/learned\.md/i.test(command) || !isLearning()) return undefined
  const isWritten = asPlain(command)
    .split(asPlain(getLearnedPath()))
    .slice(0, -1)
    .some(before => WRITES_TO_NEXT.test(before))
  return isWritten
    ? refuse(`A shell does not write ${getLearnedPath()}. ${WHICH_TOOL}`)
    : undefined
}

type Similar = { path: string; line: string }

/** The closest ones are enough to tell. */
const MOST_SIMILAR = 3
/**
 * Lines in the files of the user and in the list that may say the same as a
 * new one. Whether they do, only the model can tell, so it is asked before
 * anything is saved. Each line is a reason once: the same call then goes
 * through, and nothing new is lost.
 */
async function toAskAbout(
  { added, removed, before }: LearnedPlan,
  turn?: string,
): Promise<Similar[]> {
  // Who changes a line has seen it.
  if (added.length === 0 || removed.length > 0) return []
  const files = (await getMemoryFiles()).filter(
    ({ type, path }) => type === 'User' && !isLearnedFile(path),
  )
  const similar = [...files, { path: getLearnedPath(), content: before }]
    .flatMap(({ path, content }) =>
      linesLike(added, content).map(found => ({ path, ...found })),
    )
    .sort((a, b) => b.close - a.close)
  return similar.some(({ line }) => !askedIn(turn).includes(line)) ? similar : []
}

/**
 * Undefined for any other file, and where no window shows what is saved: then
 * it is a file of the user's settings, which the tools ask about.
 */
export async function learnedPermission(
  input: Call,
  { getAppState, queryTracking }: ToolUseContext,
): Promise<PermissionDecision | undefined> {
  if (!isLearnedFile(input.file_path) || !getIsInteractive()) return undefined
  const { toolPermissionContext } = getAppState()
  const path = getLearnedPath()
  if (matchingRuleForInput(path, toolPermissionContext, 'edit', 'deny')) {
    return undefined
  }
  const plan = planLearned(input)
  if (
    learnMode() === 'on' ||
    'problem' in plan ||
    changesNothing(plan) ||
    (await toAskAbout(plan, queryTracking?.chainId)).length > 0
  ) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'other',
        reason: 'The user switched on saving for all projects',
      },
    }
  }
  return {
    behavior: 'ask',
    message: 'The user wants to be asked before something is saved for all projects.',
    decisionReason: {
      type: 'safetyCheck',
      reason: '/learn ask',
      classifierApprovable: false,
      evenInBypass: true,
    },
  }
}

/** Undefined for any other file. */
export async function callLearned(
  input: Call,
  { readFileState, queryTracking }: ToolUseContext,
): Promise<LearnedResult | undefined> {
  if (!isLearnedFile(input.file_path)) return undefined
  const turn = queryTracking?.chainId
  const wanted = planLearned(input)
  const similar = 'problem' in wanted ? [] : await toAskAbout(wanted, turn)
  if (similar.length > 0) {
    askedNow(similar.map(({ line }) => line), turn)
    const closest = similar.slice(0, MOST_SIMILAR)
    return {
      added: [],
      removed: [],
      similar: closest.map(({ path, line }) => `${getDisplayPath(path)}: ${line}`),
      message: askAbout(closest),
    }
  }
  // From here to the file without a pause, so that no other change is lost.
  const plan = planLearned(input)
  // The file changed since the call was checked.
  if ('problem' in plan) throw new Error(explain(plan))
  saveLearned(plan)
  renewKnownList(readFileState, getLearnedPath(), plan.before, plan.after)
  return {
    added: plan.added.map(sentenceOf),
    removed: plan.removed.map(sentenceOf),
    message: describe(plan),
  }
}

const askAbout = (similar: Similar[]): string =>
  `Not saved yet, because this is there already for all projects:
${similar.map(({ path, line }) => `- ${line} (${path})`).join('\n')}

If it says the same, leave it at that and tell the user where it is written. If yours says something else, send the same call once more, and it is saved. If yours takes the place of a line of learned.md, change that line with Edit. Leave every other file as it is.`

function describe({ added, removed, known }: LearnedPlan): string {
  const parts = (
    [
      ['Saved for all projects:', added],
      ['Removed:', removed],
      ['Already there, so not saved again:', known],
    ] as const
  ).flatMap(([heading, lines]) =>
    lines.length > 0 ? [`${heading}\n${lines.join('\n')}`] : [],
  )
  return parts.length > 0 ? parts.join('\n\n') : 'Nothing changed.'
}

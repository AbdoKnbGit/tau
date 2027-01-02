import { feature } from 'bun:bundle'
import { basename, extname, isAbsolute, join, relative, sep } from 'path'
import { getKairosActive } from '../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import { agentMemoryDirOf } from '../tools/AgentTool/agentMemory.js'
import { logForDebugging } from '../utils/debug.js'
import { isENOENT } from '../utils/errors.js'
import {
  getFileModificationTime,
  writeFileSyncAndFlush_DEPRECATED,
} from '../utils/file.js'
import { readFileSyncWithMetadata } from '../utils/fileRead.js'
import { getFsImplementation } from '../utils/fsOperations.js'
import { checkWritePermissionForTool } from '../utils/permissions/filesystem.js'
import { ENTRYPOINT_NAME, listsNote, memoryIndexLine } from './memoryIndex.js'
import { getAutoMemPath, isAutoMemoryEnabled, LEARNED_SUBDIR } from './paths.js'

function comparableName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

/** The folder whose MEMORY.md lists this file, if the file is a note. */
function listedFolder(filePath: string): string | undefined {
  if (extname(filePath).toLowerCase() !== '.md') return
  if (!isAutoMemoryEnabled()) return
  if (
    comparableName(basename(filePath)) === comparableName(ENTRYPOINT_NAME)
  ) return

  const agentDir = agentMemoryDirOf(filePath)
  if (agentDir) return agentDir

  const memoryDir = getAutoMemPath()
  const topic = relative(memoryDir, filePath)
  if (
    !topic ||
    isAbsolute(topic) ||
    topic === '..' ||
    topic.startsWith(`..${sep}`)
  ) return
  const parts = topic.split(sep).map(comparableName)
  const first = parts[0]!
  if (first === LEARNED_SUBDIR || first === 'logs') return
  if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_moth_copse', false)) return
  if (feature('KAIROS') && getKairosActive()) return
  if (first !== 'team') return memoryDir

  if (
    !feature('TEAMMEM') ||
    !getFeatureValue_CACHED_MAY_BE_STALE('tengu_herring_clock', false) ||
    parts[1] === LEARNED_SUBDIR ||
    parts[1] === 'logs'
  ) return
  return join(memoryDir, topic.split(sep)[0]!)
}

/**
 * For a change of the list that the conversation learns of in another way: if
 * it knows the list as it was, it is not told of it as somebody else's change.
 */
export function renewKnownList(
  readFileState: ToolUseContext['readFileState'],
  indexPath: string,
  before: string,
  after: string,
): void {
  const known = readFileState.get(indexPath) ?? {
    // A file that is not there yet is forgotten each time it is looked for.
    content: '',
    offset: undefined,
    limit: undefined,
    isPartialView: true,
    seenRanges: undefined,
  }
  if (
    (known.offset ?? 1) > 1 ||
    known.limit !== undefined ||
    known.content.replaceAll('\r\n', '\n') !== before
  ) return
  readFileState.set(indexPath, {
    content: after,
    timestamp: getFileModificationTime(indexPath),
    // As after an Edit: a Read sends the file again.
    offset: undefined,
    limit: undefined,
    ...(known.isPartialView && { isPartialView: true }),
    ...(known.seenRanges && { seenRanges: known.seenRanges }),
  })
}

/**
 * Keeps MEMORY.md in step with a note that Write or Edit has just saved: a new
 * note gets its line, and the line that was added here is renewed when the
 * note's name or description changes. A line in anybody else's words stays.
 *
 * Returns what to tell the model, so that it does not edit the list itself. It
 * already knows the note, so the change is not reported to it as one made by
 * somebody else. The list is left alone where `tool` would have to ask.
 *
 * Synchronous from reading the list to writing it, so that helpers saving at
 * the same time keep each other's lines. The note is saved already: whatever
 * goes wrong here must not turn that into an error. A line that is missing in
 * the file is added when the next conversation opens (memoryIndexView).
 */
export function updateMemoryIndex(
  tool: Tool,
  notePath: string,
  before: string | null,
  now: string,
  {
    readFileState,
    getAppState,
  }: Pick<ToolUseContext, 'readFileState' | 'getAppState'>,
): string | undefined {
  try {
    const memoryDir = listedFolder(notePath)
    if (!memoryDir) return
    const indexPath = join(memoryDir, ENTRYPOINT_NAME)
    const permission = checkWritePermissionForTool(
      tool,
      { file_path: indexPath },
      getAppState().toolPermissionContext,
    )
    if (permission.behavior !== 'allow') return

    let index: ReturnType<typeof readFileSyncWithMetadata> | undefined
    try {
      index = readFileSyncWithMetadata(indexPath)
    } catch (error) {
      if (!isENOENT(error)) return
    }
    if (index && index.encoding !== 'utf8') return
    const text = index?.content ?? ''
    const newline = index?.lineEndings === 'CRLF' ? '\r\n' : '\n'

    const file = relative(memoryDir, notePath)
    const line = memoryIndexLine(file, now)
    const isListed = listsNote(text, memoryDir, file)
    let updated: string
    if (isListed) {
      const added = before === null ? line : memoryIndexLine(file, before)
      const lines = text.split('\n')
      const at = added === line ? -1 : lines.indexOf(added)
      if (at === -1) return
      lines[at] = line
      updated = lines.join('\n')
      writeFileSyncAndFlush_DEPRECATED(
        indexPath,
        updated.replaceAll('\n', newline),
        { encoding: 'utf8' },
      )
    } else {
      const gap = text === '' || text.endsWith('\n') ? '' : '\n'
      updated = `${text}${gap}${line}\n`
      // Appended, so a line that another session adds meanwhile is not lost.
      getFsImplementation().appendFileSync(
        indexPath,
        `${gap}${line}\n`.replaceAll('\n', newline),
      )
    }

    renewKnownList(readFileState, indexPath, text, updated)
    return `Its line in ${ENTRYPOINT_NAME} was ${isListed ? 'updated' : 'added'} automatically.`
  } catch (error) {
    logForDebugging(`Could not update the memory index: ${error}`)
    return
  }
}

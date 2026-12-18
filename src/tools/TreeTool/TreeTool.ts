import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { join, normalize } from 'path'
import React from 'react'
import { z } from 'zod/v4'
import { FallbackToolUseErrorMessage } from '../../components/FallbackToolUseErrorMessage.js'
import { MessageResponse } from '../../components/MessageResponse.js'
import { TOOL_SUMMARY_MAX_LENGTH } from '../../constants/toolLimits.js'
import { Text } from '../../ink.js'
import type { ValidationResult } from '../../Tool.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { getCwd } from '../../utils/cwd.js'
import { isENOENT } from '../../utils/errors.js'
import {
  FILE_NOT_FOUND_CWD_NOTE,
  getDisplayPath,
  suggestPathUnderCwd,
} from '../../utils/file.js'
import {
  buildFolderTree,
  findIgnoredPlaces,
  listedFilePaths,
  planFolderTree,
  renderFolderTree,
} from '../../utils/folderTree.js'
import { truncate } from '../../utils/format.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import { listFolderFiles } from '../../utils/glob.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { expandPath } from '../../utils/path.js'
import { checkReadPermissionForTool } from '../../utils/permissions/filesystem.js'
import type { PermissionDecision } from '../../utils/permissions/PermissionResult.js'
import { semanticBoolean } from '../../utils/semanticBoolean.js'
import { semanticNumber } from '../../utils/semanticNumber.js'
import { DESCRIPTION, TREE_TOOL_NAME } from './prompt.js'

const DEFAULT_DEPTH = 2
const MAX_DEPTH = 10
/** Output bounds: about 3K tokens at most, typically far less. */
const LIMITS = { rootEntries: 50, folderEntries: 25, maxLines: 300 }
/** Files measured at once when looking up sizes. */
const STAT_CONCURRENCY = 16

const inputSchema = lazySchema(() =>
  z.strictObject({
    path: z
      .string()
      .optional()
      .describe('Folder to show; omit for the current working directory'),
    depth: semanticNumber(z.number().int().positive().optional()).describe(
      'Levels of subfolders to open; default 2, use 1 for only this folder\'s own entries',
    ),
    include_ignored: semanticBoolean(z.boolean().optional()).describe(
      'Also list files excluded by .gitignore/.ignore rules; default false',
    ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    root: z.string().describe('Absolute path of the folder shown'),
    numFiles: z
      .number()
      .describe('Files found below the folder (ignored ones only when included)'),
    complete: z
      .boolean()
      .describe('False when the walk stopped at its file cap or time limit'),
    tree: z.string().describe('The listing as the model sees it'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

function depthOf(depth: number | undefined): number {
  if (depth === undefined || !Number.isFinite(depth)) return DEFAULT_DEPTH
  return Math.min(MAX_DEPTH, Math.max(1, Math.floor(depth)))
}

/**
 * Byte sizes of the listed files, by their '/'-joined path below `root`. Only
 * metadata is read, never content, so cloud placeholder files (OneDrive,
 * iCloud) are not downloaded. A file that cannot be measured is left out.
 */
async function measureFiles(
  root: string,
  paths: readonly string[],
): Promise<Map<string, number>> {
  const fs = getFsImplementation()
  const sizes = new Map<string, number>()
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const path = paths[next++]!
      try {
        const stats = await fs.stat(join(root, ...path.split('/')))
        if (stats.isFile()) sizes.set(path, stats.size)
      } catch {
        // Listed without a size.
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(STAT_CONCURRENCY, paths.length) }, worker),
  )
  return sizes
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
}

export function userFacingName(): string {
  return 'Tree'
}

export function getToolUseSummary(
  input: Partial<{ path: string }> | undefined,
): string | null {
  const path = input?.path ? getDisplayPath(input.path) : '.'
  return truncate(path, TOOL_SUMMARY_MAX_LENGTH)
}

export function renderToolUseMessage(
  {
    path,
    depth,
    include_ignored,
  }: Partial<{ path: string; depth: number; include_ignored: boolean }>,
  { verbose }: { verbose: boolean },
): React.ReactNode {
  const parts = [`path: "${path ? (verbose ? path : getDisplayPath(path)) : '.'}"`]
  if (depth !== undefined) parts.push(`depth: ${depth}`)
  // Streaming input can still hold the string form.
  if (String(include_ignored) === 'true') parts.push('including ignored files')
  return parts.join(', ')
}

export function renderToolResultMessage(
  output: Output,
  _progress: unknown,
  { verbose }: { verbose: boolean },
): React.ReactNode {
  const summary = `Listed ${plural(output.numFiles, 'file', 'files')}${output.complete ? '' : ' (stopped early)'}`
  return React.createElement(
    MessageResponse,
    null,
    React.createElement(Text, null, verbose ? output.tree : summary),
  )
}

export function renderToolUseErrorMessage(
  result: ToolResultBlockParam['content'],
  { verbose }: { verbose: boolean },
): React.ReactNode {
  return React.createElement(FallbackToolUseErrorMessage, { result, verbose })
}

export const TreeTool = buildTool({
  name: TREE_TOOL_NAME,
  searchHint: 'folder layout directory structure overview',
  maxResultSizeChars: 100_000,
  async description() {
    return DESCRIPTION
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    return `Listing ${getToolUseSummary(input) ?? '.'}`
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  toAutoClassifierInput(input) {
    return input.path ?? '.'
  },
  isSearchOrReadCommand() {
    return { isSearch: false, isRead: false, isList: true }
  },
  getPath({ path }): string {
    return path ? expandPath(path) : getCwd()
  },
  async validateInput({ path }): Promise<ValidationResult> {
    if (!path) return { result: true }
    const absolutePath = expandPath(path)
    // SECURITY: no filesystem probe of UNC paths before permission (NTLM).
    if (absolutePath.startsWith('\\\\') || absolutePath.startsWith('//')) {
      return { result: true }
    }
    let stats
    try {
      stats = await getFsImplementation().stat(absolutePath)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        const cwdSuggestion = await suggestPathUnderCwd(absolutePath)
        let message = `Directory does not exist: ${path}. ${FILE_NOT_FOUND_CWD_NOTE} ${getCwd()}.`
        if (cwdSuggestion) message += ` Did you mean ${cwdSuggestion}?`
        return { result: false, message, errorCode: 1 }
      }
      throw e
    }
    if (!stats.isDirectory()) {
      return {
        result: false,
        message: `Path is not a directory: ${path}. Use Read to open a file.`,
        errorCode: 2,
      }
    }
    return { result: true }
  },
  async checkPermissions(input, context): Promise<PermissionDecision> {
    return checkReadPermissionForTool(
      TreeTool,
      input,
      context.getAppState().toolPermissionContext,
    )
  },
  async prompt() {
    return DESCRIPTION
  },
  renderToolUseMessage,
  renderToolUseErrorMessage,
  renderToolResultMessage,
  extractSearchText({ tree }) {
    return tree
  },
  async call(input, { abortController, getAppState }) {
    const root = normalize(TreeTool.getPath(input))
    const depth = depthOf(input.depth)
    const listing = await listFolderFiles(
      root,
      abortController.signal,
      getAppState().toolPermissionContext,
      { includeIgnored: input.include_ignored === true, ignoredDepth: depth + 2 },
    )
    const folder = buildFolderTree(listing.files)
    const plan = planFolderTree(folder, { depth, ...LIMITS })
    const sizes = await measureFiles(root, listedFilePaths(plan))

    // Notes go right under the header: the first lines are the ones that
    // survive when a long result is cut to a preview.
    const notes: string[] = []
    if (!listing.complete) {
      notes.push(
        `(Stopped after ${plural(folder.fileCount, 'file', 'files')} to stay fast, so the counts are lower bounds. Pass a narrower path to see the rest.)`,
      )
    }
    if (listing.shallowWithIgnored) {
      const places = findIgnoredPlaces(listing.files, listing.shallowWithIgnored)
      if (places.names.length > 0) {
        const more = places.more > 0 ? ` and ${places.more} more` : ''
        notes.push(
          `(Left out by .gitignore/.ignore rules: ${places.names.join(', ')}${more}. Pass include_ignored: true to list them.)`,
        )
      }
    }
    if (plan.closedForSpace > 0) {
      notes.push(
        `(${plural(plan.closedForSpace, 'folder was', 'folders were')} left closed to keep this short; call Tree on a folder to see inside it.)`,
      )
    }

    const tree = renderFolderTree(root, folder, plan, sizes, {
      complete: listing.complete,
      notes,
    })
    return {
      data: {
        root,
        numFiles: folder.fileCount,
        complete: listing.complete,
        tree,
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: output.tree,
    }
  },
} satisfies ToolDef<InputSchema, Output>)

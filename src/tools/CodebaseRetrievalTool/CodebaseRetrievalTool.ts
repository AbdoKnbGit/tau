import { execFile } from 'child_process'
import { realpathSync, statSync } from 'fs'
import { lstat, readFile, stat } from 'fs/promises'
import { createElement } from 'react'
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from 'path'
import { z } from 'zod/v4'

import { buildTool, type ToolDef, type ToolPermissionContext } from '../../Tool.js'
import { Text } from '../../ink.js'
import { getCwd } from '../../utils/cwd.js'
import { decodeFileBytes } from '../../utils/fileEncoding.js'
import { getPathsForPermissionCheck } from '../../utils/fsOperations.js'
import { lazySchema } from '../../utils/lazySchema.js'
import {
  checkReadPermissionForTool,
  getFileReadIgnorePatterns,
  matchingRuleForInput,
} from '../../utils/permissions/filesystem.js'
import type { PermissionDecision } from '../../utils/permissions/PermissionResult.js'
import { projectWalkArgs } from '../../utils/projectFiles.js'
import { getRipgrepTimeoutMs, ripGrep, ripGrepStream } from '../../utils/ripgrep.js'
import { CODEBASE_RETRIEVAL_TOOL_NAME } from './constants.js'
import { createRanking, MAX_LINE_LENGTH, type RankedFile } from './ranking.js'

const DESCRIPTION =
  'Find where behavior lives in this repo from a plain-language question — "where is X handled", "what should I change to do Y", "how does Z work". Ranks files by intent instead of matching text. Read-only.'

const PROMPT = `Search the local repository by intent using lightweight lexical scoring and return ranked files with snippets. This is read-only.

Use when the user asks where behavior lives, how a feature works, what to change for an intent, or when broad semantic-style repo orientation is useful before Grep/LSP/Read. Prefer CodeGraph first when a .codegraph directory exists.`

/**
 * Binary and generated formats, skipped without being opened.
 *
 * This is a denylist on purpose. It used to be an allowlist of ~28 source
 * extensions, which silently made whole projects invisible: a folder holding
 * `.ipynb`, `.txt` and `.csv` reported "searched 1 file" and "no matches",
 * and a model handed that answer twice has nothing left to work with. Any
 * allowlist is a promise to have thought of every language and every layout,
 * which is not a promise this tool can keep — so it now reads what is not
 * known to be binary, and {@link looksBinary} catches whatever slips through.
 */
const SKIP_EXTS = new Set([
  // images / media
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif', '.tiff',
  '.svgz', '.psd', '.mp3', '.wav', '.ogg', '.flac', '.mp4', '.avi', '.mov',
  '.mkv', '.webm',
  // archives / documents
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.jar', '.war',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt',
  // executables / objects / fonts
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.obj', '.a', '.lib', '.pdb',
  '.class', '.pyc', '.pyo', '.wasm', '.node', '.ttf', '.otf', '.woff',
  '.woff2', '.eot',
  // datastores and model weights — an ML checkout is mostly these
  '.db', '.sqlite', '.sqlite3', '.mdb', '.parquet', '.feather', '.arrow',
  '.pkl', '.pickle', '.joblib', '.npy', '.npz', '.h5', '.hdf5', '.pt', '.pth',
  '.ckpt', '.safetensors', '.onnx', '.pb', '.tflite', '.gguf', '.msgpack',
  // generated text that is real, searchable, and never what anyone means
  '.map', '.min.js', '.min.css',
])

/** Larger files are data or generated code. */
const MAX_FILE_BYTES = 1_000_000
/** Files read one by one, because ripgrep did not search them, at most. */
const MAX_FILES_READ = 15_000
const READS_AT_ONCE = 16
/** How long lines are counted before the screen and the keyboard get a turn. */
const TURN_MS = 10
const SNIPPET_LENGTH = 540

/**
 * `extname` sees only the last dot, so the compound suffixes in
 * {@link SKIP_EXTS} are matched against the whole name.
 */
function isSkippedFile(name: string): boolean {
  const lower = name.toLowerCase()
  if (SKIP_EXTS.has(extname(lower))) return true
  return lower.endsWith('.min.js') || lower.endsWith('.min.css')
}

/**
 * Binary content that carries no telltale extension (or none at all). Same
 * test git uses: a NUL byte near the start means the bytes are not text.
 */
function looksBinary(content: string): boolean {
  return content.lastIndexOf('\0', 4096) !== -1
}

/**
 * Notebook JSON is mostly bookkeeping — cell metadata, execution counts,
 * base64 image outputs. Scoring and quoting that rather than the code would
 * let a notebook match on noise and then return a snippet of nothing, so the
 * cell sources stand in for the file.
 */
function extractNotebookSource(content: string): string {
  try {
    const cells = (JSON.parse(content) as { cells?: unknown }).cells
    if (!Array.isArray(cells)) return content
    const parts: string[] = []
    for (const cell of cells) {
      const source = (cell as { source?: unknown } | null)?.source
      if (typeof source === 'string') parts.push(source)
      else if (Array.isArray(source)) parts.push(source.join(''))
    }
    return parts.length > 0 ? parts.join('\n') : content
  } catch {
    return content
  }
}

const inputSchema = lazySchema(() =>
  z.strictObject({
    query: z.string().min(1).describe('Natural-language repo search query.'),
    root: z
      .string()
      .optional()
      .describe('Directory to search. Defaults to the current working directory.'),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(30)
      .optional()
      .describe('Maximum matches to return. Defaults to 10.'),
    includeSnippets: z
      .boolean()
      .optional()
      .describe('Include short matching snippets. Defaults to true.'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const matchSchema = z.object({
  path: z.string(),
  relativePath: z.string(),
  score: z.number(),
  reason: z.string(),
  snippet: z.string().optional(),
})

const outputSchema = lazySchema(() =>
  z.object({
    query: z.string(),
    root: z.string(),
    matches: z.array(matchSchema),
    searchedFiles: z.number(),
    truncated: z.boolean(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>
type Match = z.infer<typeof matchSchema>
export type RetrieveCodebaseInput = {
  query: string
  root?: string
  maxResults?: number
  includeSnippets?: boolean
}
export type RetrieveCodebaseOptions = {
  /** Its read-deny rules apply to every file, the same as for Read. */
  permissionContext: ToolPermissionContext
  signal?: AbortSignal
}

function renderText(message: string): React.ReactNode {
  return createElement(Text, null, message)
}

function safeStat(path: string) {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

function resolveRoot(root: string | undefined): string {
  const cwd = getCwd()
  const value = root?.trim() ? root.trim() : cwd
  return isAbsolute(value) ? value : resolve(cwd, value)
}

/**
 * Files git would show: tracked, plus untracked ones that are not ignored.
 *
 * Ignored trees are not just wasted budget, they are wrong answers. A repo
 * that vendors other checkouts, or a `.claude/worktrees/` copy of itself,
 * hands back a stale near-identical twin of the file the caller wanted —
 * same basename, same path shape, months out of date — and the walk can burn
 * its entire file budget inside them before reaching the project's own src.
 * .gitignore already records which of those the project disowns, so this asks
 * git rather than guessing with directory names.
 *
 * Paths are relative to the root, with `/` between folders. Null when the root
 * is not a git repo, git is missing, or the listing is unusable: then ripgrep's
 * own walk decides, which reads the same ignore files without git.
 */
function listGitFiles(
  root: string,
  signal: AbortSignal,
): Promise<string[] | null> {
  return new Promise(done => {
    execFile(
      'git',
      ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 10_000,
        windowsHide: true,
        signal,
      },
      (error, stdout) => {
        // A file with a merge conflict is listed once per version.
        const files = error ? [] : [...new Set(stdout.split('\0').filter(Boolean))]
        done(files.length > 0 ? files : null)
      },
    )
  })
}

/**
 * A test for the files Read would refuse under a read-deny rule, or null when
 * there are no such rules. It asks the Read tool's own matcher about the
 * listed path and about where that path really leads: a symlinked file, or a
 * search folder reached through a symlink (macOS `/tmp`). A snippet never
 * shows what Read would not.
 */
function readDenyCheck(
  root: string,
  context: ToolPermissionContext,
): ((path: string, isLink: boolean) => boolean) | null {
  const hasRules = [...getFileReadIgnorePatterns(context).values()].some(
    patterns => patterns.length > 0,
  )
  if (!hasRules) return null
  const denied = (path: string) =>
    matchingRuleForInput(path, context, 'read', 'deny') !== null
  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch {}
  return (path, isLink) =>
    denied(path) ||
    (realRoot !== root && denied(join(realRoot, relative(root, path)))) ||
    (isLink && getPathsForPermissionCheck(path).some(denied))
}

const isNotebook = (path: string) => /\.ipynb$/i.test(path)

/** `path` below `root`, with `/` between folders. */
function pathBelow(root: string, path: string): string {
  const start = root.endsWith(sep) ? root : root + sep
  const below = path.startsWith(start) ? path.slice(start.length) : relative(root, path)
  return sep === '\\' ? below.replaceAll('\\', '/') : below
}

const CUT_LINE = ' [... omitted end of long line]'

/**
 * Hands every line ripgrep finds under `root` to `onLine`. True when it went
 * through all the files; a search that was stopped or failed gives false and
 * keeps what it found.
 */
async function searchLines(
  args: string[],
  root: string,
  signal: AbortSignal,
  onLine: (path: string, line: number, text: string) => void,
): Promise<boolean> {
  let path = ''
  let found = false
  let turnStart = performance.now()
  try {
    await ripGrepStream(
      [
        ...args,
        // Source with a zero byte in it is still source.
        '--text',
        '--heading',
        '--null',
        '--line-number',
        '--no-messages',
        '--color',
        'never',
        '--max-columns',
        String(MAX_LINE_LENGTH),
        '--max-columns-preview',
      ],
      root,
      signal,
      lines => {
        for (const line of lines) {
          // `path NUL number:text` starts a file, `number:text` goes on with
          // it, and a blank line ends it.
          let start = 0
          if (!/^\d+:/.test(line)) {
            start = line.indexOf('\0') + 1
            if (start === 0) continue
            path = pathBelow(root, line.slice(0, start - 1))
          }
          const colon = line.indexOf(':', start)
          const number = Number(line.slice(start, colon))
          if (!(number > 0)) continue
          found = true
          const text = line.slice(colon + 1)
          onLine(
            path,
            number,
            text.endsWith(CUT_LINE) ? text.slice(0, -CUT_LINE.length) : text,
          )
        }
        if (performance.now() - turnStart < TURN_MS) return
        return new Promise(goOn =>
          setImmediate(() => {
            turnStart = performance.now()
            goOn()
          }),
        )
      },
      { globsRelativeToTarget: true },
    )
    return true
  } catch (error) {
    // Status 2 after results: it went on past something it could not read.
    return found && (error as { code?: unknown }).code === 2
  }
}

/** A file's text as it is ranked and quoted, or null when it holds none. */
async function readText(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null
    const { text } = decodeFileBytes(await readFile(path))
    if (looksBinary(text)) return null
    return isNotebook(path) ? extractNotebookSource(text) : text
  } catch {
    return null
  }
}

/** Why a file is listed, starting with the place to open it at. */
function reasonFor(file: RankedFile, line: number | undefined): string {
  const words = file.words.slice(0, 6).join(', ')
  if (file.definition) {
    const { symbol, line: at } = file.definition
    return `defines ${symbol} at line ${at}${words && `; ${words}`}`
  }
  if (line === undefined) return `file name: ${words}`
  // Lines of a notebook's code are not lines of the file.
  return `${isNotebook(file.path) ? 'notebook' : `line ${line}`}: ${words}`
}

/**
 * The files that answer the question, best first (see {@link createRanking}).
 *
 * What the project disowns (a virtualenv holds tens of thousands of `.py`
 * files) is never searched: inside a repository git decides, and anywhere else
 * the project's own ignore files do, read by ripgrep the way Grep reads them.
 * Neither needs a list of folder names.
 */
export async function retrieveCodebase(
  input: RetrieveCodebaseInput,
  { permissionContext, signal = new AbortController().signal }: RetrieveCodebaseOptions,
): Promise<Output> {
  const root = resolveRoot(input.root)
  if (!safeStat(root)?.isDirectory()) {
    return { query: input.query, root, matches: [], searchedFiles: 0, truncated: false }
  }
  // Paths are printed under the root as spelled; give it one spelling.
  const dir = normalize(root)
  const ranking = createRanking(input.query)
  const stop = AbortSignal.any([signal, AbortSignal.timeout(getRipgrepTimeoutMs())])
  const args = [
    // A user's ripgrep settings could change what is printed.
    '--no-config',
    ...(await projectWalkArgs(dir, {
      hidden: 'all',
      maxFileBytes: MAX_FILE_BYTES,
      signal: stop,
    })),
    '--iglob',
    `!*{${[...SKIP_EXTS].join(',')}}`,
  ]
  const notebooks = new Set<string>()
  const [listed, walked, searched] = await Promise.all([
    listGitFiles(dir, stop),
    ripGrep(['--files', ...args], dir, stop, { globsRelativeToTarget: true }).then(
      paths => ({ paths, error: undefined }),
      (error: unknown) => ({ paths: [] as string[], error }),
    ),
    ranking.needles.length === 0 ||
      searchLines(
        ['--fixed-strings', '--ignore-case', ...ranking.needles.flatMap(text => ['-e', text]), ...args],
        dir,
        stop,
        (path, line, text) => {
          // Lines of a notebook's file are not lines of its code.
          if (isNotebook(path)) notebooks.add(path)
          else ranking.addLine(path, line, text)
        },
      ),
    ranking.definitionPattern !== undefined &&
      searchLines(['-e', ranking.definitionPattern, ...args], dir, stop, ranking.addDefinition),
  ])
  signal.throwIfAborted()
  if (listed === null && walked.error !== undefined) throw walked.error

  // Ripgrep does not search everything git lists: not a symlink, nor a tracked
  // file under an ignored folder. Those files are read here, and so are
  // notebooks, and everything if ripgrep fails.
  const isReadDenied = readDenyCheck(dir, permissionContext)
  const byRipgrep = new Set(walked.paths.map(path => pathBelow(dir, path)))
  const files: string[] = []
  const unread: string[] = []
  for (const path of listed ?? byRipgrep) {
    if (isSkippedFile(path)) continue
    const done = ranking.has(path) || (searched && byRipgrep.has(path))
    if (done && !notebooks.has(path)) {
      if (!isReadDenied?.(join(dir, path), false)) files.push(path)
    } else {
      unread.push(path)
    }
  }
  const toRead = unread.slice(0, MAX_FILES_READ)
  for (let at = 0; at < toRead.length && !stop.aborted; at += READS_AT_ONCE) {
    await Promise.all(
      toRead.slice(at, at + READS_AT_ONCE).map(async relativePath => {
        const path = join(dir, relativePath)
        if (isReadDenied) {
          const isLink = await lstat(path).then(info => info.isSymbolicLink(), () => false)
          if (isReadDenied(path, isLink)) return
        }
        const text = await readText(path)
        if (text === null) return
        files.push(relativePath)
        ranking.addText(relativePath, text)
      }),
    )
  }
  signal.throwIfAborted()

  const matches: Match[] = []
  for (const file of ranking.rank(files)) {
    if (matches.length >= (input.maxResults ?? 10)) break
    const path = join(dir, file.path)
    const text = await readText(path)
    if (text === null) continue
    const quote = ranking.excerpt(file, text, SNIPPET_LENGTH)
    matches.push({
      path,
      relativePath: normalize(file.path),
      score: Math.round(file.score * 100),
      reason: reasonFor(file, quote?.line),
      ...(input.includeSnippets !== false && quote && { snippet: quote.text }),
    })
  }
  return {
    query: input.query,
    root,
    matches,
    searchedFiles: files.length,
    truncated: stop.aborted || unread.length > toRead.length,
  }
}

export const CodebaseRetrievalTool = buildTool({
  name: CODEBASE_RETRIEVAL_TOOL_NAME,
  searchHint: 'semantic repository retrieval',
  maxResultSizeChars: 200_000,
  async description() {
    return DESCRIPTION
  },
  async prompt() {
    return PROMPT
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  userFacingName() {
    return 'Retrieving code'
  },
  isReadOnly() {
    return true
  },
  isConcurrencySafe() {
    return true
  },
  toAutoClassifierInput(input) {
    return `${input.query} ${input.root ?? ''}`.trim()
  },
  getPath({ root }): string {
    return resolveRoot(root)
  },
  // The same check as Glob and Grep: a folder outside the working folders
  // needs approval, and a folder a read-deny rule covers is refused.
  async checkPermissions(input, context): Promise<PermissionDecision> {
    return checkReadPermissionForTool(
      CodebaseRetrievalTool,
      input,
      context.getAppState().toolPermissionContext,
    )
  },
  async validateInput(input) {
    if (!input.query?.trim()) {
      return { result: false, message: 'CodebaseRetrieval requires a non-empty query.', errorCode: 1 }
    }
    return { result: true }
  },
  renderToolUseMessage(input) {
    return renderText(input.query ? `Retrieving code for ${input.query}` : 'Retrieving code')
  },
  renderToolResultMessage(output) {
    return renderText(`${output.matches.length} match(es) from ${output.searchedFiles} file(s)`)
  },
  async call(input, { abortController, getAppState }) {
    return {
      data: await retrieveCodebase(input, {
        permissionContext: getAppState().toolPermissionContext,
        signal: abortController.signal,
      }),
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const lines = [
      `Query: ${output.query}`,
      `Root: ${output.root}`,
      `Searched files: ${output.searchedFiles}${output.truncated ? ' (truncated)' : ''}`,
      '',
      'Matches:',
      ...(output.matches.length
        ? output.matches.flatMap(match => [
            `- ${match.relativePath} (score ${match.score}): ${match.reason}`,
            ...(match.snippet ? [`  snippet: ${match.snippet}`] : []),
          ])
        : ['- none found']),
    ]
    return { type: 'tool_result', tool_use_id: toolUseID, content: lines.join('\n') }
  },
} satisfies ToolDef<InputSchema, Output>)

import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  sep,
} from 'path'
import type { ToolPermissionContext } from '../Tool.js'
import { getGrepIgnoreArgs } from '../tools/GrepTool/grepIgnore.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'
import { getFileReadIgnorePatterns } from './permissions/filesystem.js'
import { readDenyExclusionGlobs } from './permissions/readDenyGlobs.js'
import { getPlatform } from './platform.js'
import { getGlobExclusionsForPluginCache } from './plugins/orphanedPluginFilter.js'
import {
  getRipgrepMajorVersion,
  getRipgrepTimeoutMs,
  ripGrep,
  RipgrepTimeoutError,
  ripGrepStream,
} from './ripgrep.js'
import {
  fileNameFilterArgs,
  fileNameOnly,
  isFileNameGlob,
  segmentsUnder,
  vcsExclusionArgs,
  withoutDotSlash,
} from './searchGlobs.js'
import { plural } from './stringUtils.js'

/**
 * Extracts the static base directory from a glob pattern.
 * The base directory is everything before the first glob special character (* ? [ {).
 * Returns the directory portion and the remaining relative pattern.
 */
export function extractGlobBaseDirectory(pattern: string): {
  baseDir: string
  relativePattern: string
} {
  // Find the first glob special character: *, ?, [, {
  const globChars = /[*?[{]/
  const match = pattern.match(globChars)

  if (!match || match.index === undefined) {
    // No glob characters - this is a literal path
    // Return the directory portion and filename as pattern
    const dir = dirname(pattern)
    const file = basename(pattern)
    return { baseDir: dir, relativePattern: file }
  }

  // Get everything before the first glob character
  const staticPrefix = pattern.slice(0, match.index)

  // Find the last path separator in the static prefix
  const lastSepIndex = Math.max(
    staticPrefix.lastIndexOf('/'),
    staticPrefix.lastIndexOf(sep),
  )

  if (lastSepIndex === -1) {
    // No path separator before the glob - pattern is relative to cwd
    return { baseDir: '', relativePattern: pattern }
  }

  let baseDir = staticPrefix.slice(0, lastSepIndex)
  const relativePattern = pattern.slice(lastSepIndex + 1)

  // Handle root directory patterns (e.g., /*.txt on Unix or C:/*.txt on Windows)
  // When lastSepIndex is 0, baseDir is empty but we need to use '/' as the root
  if (baseDir === '' && lastSepIndex === 0) {
    baseDir = '/'
  }

  // Handle Windows drive root paths (e.g., C:/*.txt)
  // 'C:' means "current directory on drive C" (relative), not root
  // We need 'C:/' or 'C:\' for the actual drive root
  if (getPlatform() === 'windows' && /^[A-Za-z]:$/.test(baseDir)) {
    baseDir = baseDir + sep
  }

  return { baseDir, relativePattern }
}

/**
 * First path segment of `p` relative to `root`. A file sitting directly in
 * `root` groups under its own name. Notice-only, so a path outside `root`
 * (which should not happen) falls back to the whole path instead of throwing.
 */
function topLevelEntry(p: string, root: string): string {
  const rel = relative(root, p)
  if (!rel || rel.startsWith('..')) return p
  const cut = rel.search(/[\\/]/)
  return cut === -1 ? rel : rel.slice(0, cut)
}

/** Matches a search left out because ignore files exclude them. */
export type IgnoredMatches = {
  /** How many were left out; null when counting them failed. */
  count: number | null
  /** Where they are, largest first (see summarizeIgnored). */
  places: Array<{ path: string; count: number }>
  /** Places beyond `places`. */
  morePlaces: number
}

const MAX_IGNORED_PLACES = 5

// Name for the one-off ripgrep file type that carries a file-name glob.
const NAME_TYPE = 'taupattern'

/**
 * Files matching `pattern` that no ignore file excludes, oldest first.
 *
 * `--glob <pattern>` cannot do this alone: ripgrep lets a matching --glob
 * override every ignore rule. A directory the pattern matches (`**` and `*`
 * match them all) is walked even when ignored, and an ignored file the
 * pattern names is listed anyway. A file type is applied after the ignore
 * rules and never matches a directory, so it filters without overriding.
 * A pattern that only constrains the file name (`*.py`, `package.json`, or
 * either behind leading globstars) is exactly such a filter, and its one
 * walk goes through `listSorted`. Any other pattern keeps its own --glob,
 * and its results are kept only where a type-filtered walk found the same
 * file.
 */
async function listNotIgnored(
  pattern: string,
  walkArgs: string[],
  exclusions: string[],
  rg: (args: string[]) => Promise<string[]>,
  listSorted: (args: string[]) => Promise<string[]>,
): Promise<string[]> {
  const name = fileNameOnly(pattern)
  if (name !== null) {
    return listSorted([
      ...walkArgs,
      ...fileNameFilterArgs(NAME_TYPE, [name]),
      ...exclusions,
    ])
  }
  // Every match's name matches the pattern's last segment, so filtering on
  // it only shrinks the walk; when that segment is unusable, walk them all.
  const last = pattern.slice(pattern.lastIndexOf('/') + 1)
  const [matches, notIgnored] = await Promise.all([
    rg([...walkArgs, '--glob', pattern, ...exclusions, '--sort=modified']),
    rg([
      ...walkArgs,
      ...fileNameFilterArgs(NAME_TYPE, isFileNameGlob(last) ? [last] : []),
      ...exclusions,
    ]),
  ])
  const keep = new Set(notIgnored)
  return matches.filter(path => keep.has(path))
}

/**
 * Count the matches missing from `listed` and say where they are. Each is
 * attributed to the shallowest folder under the search root that holds no
 * listed match, so a whole ignored tree (a virtualenv, a dependency folder)
 * reads as one place instead of thousands of files; an ignored file that
 * sits beside listed ones is its own place.
 */
function summarizeIgnored(
  allMatches: string[],
  listed: string[],
  searchDir: string,
): IgnoredMatches {
  const listedSet = new Set(listed)
  let listedDirs: Set<string> | undefined
  const places = new Map<string, number>()
  let count = 0
  for (const path of allMatches) {
    if (listedSet.has(path)) continue
    count++
    if (!listedDirs) {
      listedDirs = new Set()
      for (const shown of listed) {
        const parts = segmentsUnder(shown, searchDir)
        let dir = ''
        for (let i = 0; i < parts.length - 1; i++) {
          dir = i === 0 ? parts[0]! : `${dir}/${parts[i]}`
          listedDirs.add(dir)
        }
      }
    }
    let place = ''
    for (const part of segmentsUnder(path, searchDir)) {
      place = place ? `${place}/${part}` : part
      if (!listedDirs.has(place)) break
    }
    places.set(place, (places.get(place) ?? 0) + 1)
  }
  const ranked = [...places].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  )
  return {
    count,
    places: ranked.slice(0, MAX_IGNORED_PLACES).map(([place, n]) => ({
      path: join(searchDir, ...place.split('/')),
      count: n,
    })),
    morePlaces: Math.max(0, ranked.length - MAX_IGNORED_PLACES),
  }
}

/**
 * One line telling the model what a search left out because ignore files
 * exclude it, and how to get it; null when nothing was left out.
 */
export function formatIgnoredNote(
  ignored: IgnoredMatches | undefined,
  [one, many]: [string, string] = ['match', 'matches'],
): string | null {
  if (!ignored || ignored.count === 0) return null
  if (ignored.count === null) {
    return `(${many[0]!.toUpperCase()}${many.slice(1)} excluded by .gitignore/.ignore rules are left out, and counting them failed. Pass include_ignored: true to include them.)`
  }
  const where = ignored.places.map(p => `${p.path} (${p.count})`)
  if (ignored.morePlaces > 0) {
    where.push(
      `${ignored.morePlaces} more ${plural(ignored.morePlaces, 'place')}`,
    )
  }
  const single = ignored.count === 1
  return `(Left out ${ignored.count} ${single ? one : many} excluded by .gitignore/.ignore rules: ${where.join(', ')}. Pass include_ignored: true to include ${single ? 'it' : 'them'}.)`
}

/** A listing that ran past the search time limit before it could be sorted. */
export type UnsortedMatches = {
  /** The time limit, in seconds. */
  afterSeconds: number
  /** The walk reached the end of the tree, so the files are every match. */
  complete: boolean
}

/**
 * Up to `max` matches of a walk, in the order ripgrep finds them, for at most
 * `budgetMs`. A sorted walk prints nothing until it has visited the whole
 * tree; an unsorted one prints each match as it finds it, so on a tree too
 * large to sort in time it still has matches to show. A failed walk keeps
 * what it found; only an abort of `abortSignal` is thrown.
 */
async function firstMatches(
  args: string[],
  searchDir: string,
  max: number,
  budgetMs: number,
  abortSignal: AbortSignal,
): Promise<{ paths: string[]; complete: boolean }> {
  const paths: string[] = []
  const stop = new AbortController()
  const halt = () => stop.abort()
  abortSignal.addEventListener('abort', halt, { once: true })
  const timer = setTimeout(halt, budgetMs)
  // Settles on a stop even if rg exited before the stop reached it.
  const stopped = new Promise<false>(resolve => {
    stop.signal.addEventListener('abort', () => resolve(false), { once: true })
  })
  try {
    const ended = await Promise.race([
      ripGrepStream(
        args,
        searchDir,
        stop.signal,
        lines => {
          for (const line of lines) {
            if (stop.signal.aborted || paths.length === max) break
            if (line) paths.push(line)
          }
          if (paths.length === max) halt()
        },
        { globsRelativeToTarget: true },
      ).then(
        () => true,
        () => false,
      ),
      stopped,
    ])
    abortSignal.throwIfAborted()
    return { paths, complete: ended && paths.length < max }
  } finally {
    clearTimeout(timer)
    abortSignal.removeEventListener('abort', halt)
  }
}

/**
 * The --glob exclusions every file listing applies: VCS metadata, read-deny
 * rules and orphaned plugin versions. They only remove files, so they can sit
 * after a listing's own --glob, and Glob and Tree hide exactly the same files.
 */
async function listingExclusionArgs(
  searchDir: string,
  toolPermissionContext: ToolPermissionContext,
): Promise<string[]> {
  const exclusions = vcsExclusionArgs()
  for (const glob of readDenyExclusionGlobs(
    getFileReadIgnorePatterns(toolPermissionContext),
    searchDir,
  )) {
    exclusions.push('--glob', glob)
  }
  for (const exclusion of await getGlobExclusionsForPluginCache(searchDir)) {
    exclusions.push('--glob', exclusion)
  }
  return exclusions
}

/**
 * Files of an unsorted walk, in the order ripgrep finds them, until it ends,
 * `maxFiles` are found, or `budgetMs` passes. `stopped` says the cap or the
 * time limit ended it, so more files may exist. A walk that fails keeps what
 * it found; one that fails before finding anything rethrows (ripgrep missing,
 * an unreadable folder), and an abort of `abortSignal` is always thrown.
 */
async function walkFolder(
  args: string[],
  searchDir: string,
  maxFiles: number,
  budgetMs: number,
  abortSignal: AbortSignal,
): Promise<{ paths: string[]; stopped: boolean }> {
  const paths: string[] = []
  const stop = new AbortController()
  let stopped = false
  let failure: unknown
  const halt = () => {
    stopped = true
    stop.abort()
  }
  const cancel = () => stop.abort()
  abortSignal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(halt, budgetMs)
  // Settles on a stop even if rg exited before the stop reached it.
  const stoppedEarly = new Promise<void>(resolve => {
    stop.signal.addEventListener('abort', () => resolve(), { once: true })
  })
  try {
    await Promise.race([
      ripGrepStream(
        args,
        searchDir,
        stop.signal,
        lines => {
          for (const line of lines) {
            if (stop.signal.aborted) break
            if (!line) continue
            if (paths.length === maxFiles) {
              halt()
              break
            }
            paths.push(line)
          }
        },
        { globsRelativeToTarget: true },
      ).catch((error: unknown) => {
        failure = error
      }),
      stoppedEarly,
    ])
    abortSignal.throwIfAborted()
    if (!stopped && failure !== undefined && paths.length === 0) throw failure
    return { paths, stopped }
  } finally {
    clearTimeout(timer)
    abortSignal.removeEventListener('abort', cancel)
  }
}

/** What a walk of one folder found, for the Tree tool. */
export type FolderListing = {
  /** Files under the folder, each as its path segments below it. */
  files: string[][]
  /** False when the walk stopped at the file cap or the time limit. */
  complete: boolean
  /**
   * Files a shallow walk found with ignore files switched off, as path
   * segments. Present only when ignored files are left out of `files` and
   * the listing is complete, so the two can be compared.
   */
  shallowWithIgnored?: string[][]
}

/**
 * Every file under `dir` that Glob would list for a catch-all pattern: the
 * same ignore files (outside repositories too), the same VCS, read-deny and
 * plugin-cache exclusions, and hidden files unless CLAUDE_CODE_GLOB_HIDDEN is
 * false. The walk is unsorted and stops at `maxFiles` or the ripgrep time
 * limit, reporting itself incomplete instead of failing, so a huge folder
 * still gets an overview.
 *
 * Telling a model which folders the ignore files hide (a dependency folder, a
 * virtualenv) only needs the shallow part of the tree: a second walk with
 * ignore files off goes `ignoredDepth` levels down, never into every file a
 * dependency folder holds, which on a JavaScript project is hundreds of
 * thousands of files.
 */
export async function listFolderFiles(
  dir: string,
  abortSignal: AbortSignal,
  toolPermissionContext: ToolPermissionContext,
  {
    includeIgnored = false,
    maxFiles = 100_000,
    ignoredDepth = 4,
  }: { includeIgnored?: boolean; maxFiles?: number; ignoredDepth?: number } = {},
): Promise<FolderListing> {
  const searchDir = normalize(dir)
  const hidden = isEnvTruthy(process.env.CLAUDE_CODE_GLOB_HIDDEN || 'true')
  const base = ['--files', ...(hidden ? ['--hidden'] : [])]
  const exclusions = await listingExclusionArgs(searchDir, toolPermissionContext)
  const budgetMs = getRipgrepTimeoutMs()
  const below = (paths: string[]) =>
    paths
      .map(path => segmentsUnder(path, searchDir))
      .filter(segments => segments.length > 0)

  if (includeIgnored || isEnvTruthy(process.env.CLAUDE_CODE_GLOB_NO_IGNORE)) {
    const walk = await walkFolder(
      [...base, '--no-ignore', ...exclusions],
      searchDir,
      maxFiles,
      budgetMs,
      abortSignal,
    )
    return { files: below(walk.paths), complete: !walk.stopped }
  }

  const ignoreArgs = await getGrepIgnoreArgs(
    searchDir,
    await getRipgrepMajorVersion(abortSignal),
    abortSignal,
  )
  const [listed, shallow] = await Promise.all([
    walkFolder(
      [...base, ...ignoreArgs, ...exclusions],
      searchDir,
      maxFiles,
      budgetMs,
      abortSignal,
    ),
    walkFolder(
      [
        ...base,
        '--no-ignore',
        '--max-depth',
        String(Math.max(1, Math.floor(ignoredDepth))),
        ...exclusions,
      ],
      searchDir,
      maxFiles,
      budgetMs,
      abortSignal,
    ).catch(() => null),
  ])
  return {
    files: below(listed.paths),
    complete: !listed.stopped,
    ...(!listed.stopped &&
      shallow &&
      !shallow.stopped && { shallowWithIgnored: below(shallow.paths) }),
  }
}

/**
 * Did ripgrep only complain about folders under `searchDir` that it may not
 * read? It went on past those, so finding no file elsewhere is an answer.
 */
function isAboutFoldersBelow(error: unknown, searchDir: string): boolean {
  if (!(error instanceof Error) || !error.message.startsWith('rg: ')) return false
  const below = ['./', '.\\', `${searchDir}${sep}`]
  // Further faults of one ignore file come on lines without the `rg: `.
  return error.message
    .split('\n')
    .map(line => line.replace(/^rg: /, ''))
    .every(line => below.some(start => line.startsWith(start)))
}

export async function glob(
  filePattern: string,
  cwd: string,
  { limit, offset }: { limit: number; offset: number },
  abortSignal: AbortSignal,
  toolPermissionContext: ToolPermissionContext,
  {
    includeIgnored = false,
    firstMatchesOnTimeout = false,
  }: {
    includeIgnored?: boolean
    /**
     * When the sorted listing times out, answer with the first matches an
     * unsorted walk finds (see {@link UnsortedMatches}) instead of throwing.
     * Only a listing made by one walk can: a file-name pattern, or one that
     * includes ignored files. A path pattern lists the files two walks
     * share, which needs both whole, so it still throws.
     */
    firstMatchesOnTimeout?: boolean
  } = {},
): Promise<{
  files: string[]
  truncated: boolean
  /** Total matches before the page slice. Absent when a walk cut short cannot know it. */
  total?: number
  /** Distinct top-level entries in the returned page. Set only when truncated. */
  shownEntries?: number
  /** Distinct top-level entries across every match. Set only when truncated. */
  totalEntries?: number
  /** Matches left out by ignore files. Absent when they are included. */
  ignored?: IgnoredMatches
  /** Set when the files come from an unsorted walk after the sorted listing timed out. */
  unsorted?: UnsortedMatches
}> {
  let searchDir = cwd
  let searchPattern = filePattern

  // Handle absolute paths by extracting the base directory and converting to relative pattern
  // ripgrep's --glob flag only works with relative patterns
  if (isAbsolute(filePattern)) {
    const { baseDir, relativePattern } = extractGlobBaseDirectory(filePattern)
    if (baseDir) {
      searchDir = baseDir
      searchPattern = relativePattern
    }
  }
  // Results are printed under the root as spelled, so give it one spelling:
  // `C:/x` from a model would otherwise come back as `C:/x\sub\file`.
  searchDir = normalize(searchDir)
  searchPattern = withoutDotSlash(searchPattern)

  // Use ripgrep for better memory performance
  // --files: list files instead of searching content
  // --sort=modified: sort by modification time (oldest first)
  // --hidden: include hidden files (default true, set CLAUDE_CODE_GLOB_HIDDEN=false to exclude)
  // Ignore files (.gitignore, .ignore, .rgignore) are honoured the way Grep
  // honours them, outside repositories too. include_ignored, or
  // CLAUDE_CODE_GLOB_NO_IGNORE=true for every search, lists ignored files too.
  // Note: use || instead of ?? to treat empty string as unset (defaulting to true)
  const hidden = isEnvTruthy(process.env.CLAUDE_CODE_GLOB_HIDDEN || 'true')
  const base = ['--files', ...(hidden ? ['--hidden'] : [])]

  // VCS metadata, read-deny rules and orphaned plugin versions. They follow
  // the pattern's own --glob because the last matching glob wins, and they
  // apply to the count too, so nothing they hide is reported as ignored.
  const exclusions = await listingExclusionArgs(searchDir, toolPermissionContext)

  // Every match, ignored or not.
  const everyMatch = [
    ...base,
    '--no-ignore',
    '--glob',
    searchPattern,
    ...exclusions,
  ]

  // The pattern and the deny globs are relative to the search root. A search
  // that fails (a pattern ripgrep cannot parse, a missing folder) says so
  // instead of finding nothing.
  const rg = async (args: string[]) => {
    try {
      return await ripGrep(args, searchDir, abortSignal, {
        globsRelativeToTarget: true,
        strictErrors: true,
      })
    } catch (error) {
      if (isAboutFoldersBelow(error, searchDir)) return []
      throw error
    }
  }

  // One walk's matches, oldest first; with firstMatchesOnTimeout, the first
  // ones found when sorting them all runs past the time limit, noted in
  // `listing.unsorted`.
  const listing: { unsorted?: UnsortedMatches } = {}
  const listSorted = async (args: string[]): Promise<string[]> => {
    try {
      return await rg([...args, '--sort=modified'])
    } catch (error) {
      if (
        !firstMatchesOnTimeout ||
        !(error instanceof RipgrepTimeoutError) ||
        abortSignal.aborted
      ) {
        throw error
      }
      const timeoutMs = getRipgrepTimeoutMs()
      // One past the page tells "more match" apart from "these are all".
      const first = await firstMatches(
        args,
        searchDir,
        offset + limit + 1,
        timeoutMs / 4,
        abortSignal,
      )
      if (first.paths.length === 0 && !first.complete) throw error
      listing.unsorted = {
        afterSeconds: timeoutMs / 1000,
        complete: first.complete,
      }
      return first.paths
    }
  }

  let allPaths: string[]
  let ignored: IgnoredMatches | undefined
  if (includeIgnored || isEnvTruthy(process.env.CLAUDE_CODE_GLOB_NO_IGNORE)) {
    allPaths = await listSorted(everyMatch)
  } else {
    // Counting what the ignore files leave out runs alongside the listing.
    // It is unsorted, so it costs less than the one sorted walk over every
    // file that Glob used to make.
    const counted = rg(everyMatch).then(
      paths => ({ paths }),
      (error: unknown) => ({ error }),
    )
    const ignoreArgs = await getGrepIgnoreArgs(
      searchDir,
      await getRipgrepMajorVersion(abortSignal),
      abortSignal,
    )
    allPaths = await listNotIgnored(
      searchPattern,
      [...base, ...ignoreArgs],
      exclusions,
      rg,
      listSorted,
    )
    // A listing cut short has no whole set to compare the count with.
    if (!listing.unsorted) {
      const every = await counted
      if ('paths' in every) {
        ignored = summarizeIgnored(every.paths, allPaths, searchDir)
      } else {
        abortSignal.throwIfAborted()
        logForDebugging(`Glob: counting ignored matches failed: ${every.error}`)
        ignored = { count: null, places: [], morePlaces: 0 }
      }
    }
  }

  const { unsorted } = listing

  // ripgrep returns relative paths, convert to absolute
  const absolutePaths = allPaths.map(p =>
    isAbsolute(p) ? p : join(searchDir, p),
  )

  const truncated = absolutePaths.length > offset + limit
  const files = absolutePaths.slice(offset, offset + limit)

  // Truncation-notice metadata. `--sort=modified` is oldest-first, so an
  // over-cap page is the OLDEST slice of the tree and can sit entirely inside
  // one directory — an unpacked archive or an npm install restores old mtimes
  // and sorts to the front. Without the spread, a page drawn from one folder
  // reads as if it represented the whole result. One pass over an array that
  // is already materialized, so this adds no I/O and only runs when truncated.
  // A walk cut short has no whole result to compare the page with.
  let shownEntries: number | undefined
  let totalEntries: number | undefined
  if (truncated && !unsorted) {
    const all = new Set<string>()
    for (const p of absolutePaths) all.add(topLevelEntry(p, searchDir))
    const shown = new Set<string>()
    for (const p of files) shown.add(topLevelEntry(p, searchDir))
    totalEntries = all.size
    shownEntries = shown.size
  }

  return {
    files,
    truncated,
    ...((!unsorted || unsorted.complete) && { total: absolutePaths.length }),
    ...(shownEntries !== undefined && { shownEntries }),
    ...(totalEntries !== undefined && { totalEntries }),
    ...(ignored && { ignored }),
    ...(unsorted && { unsorted }),
  }
}

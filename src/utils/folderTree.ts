/**
 * A folder's layout as a short indented listing, for the Tree tool.
 *
 * Pure: it takes the files a walk found (as path segments below the folder)
 * and returns lines, so it has no I/O, behaves the same on every OS, and is a
 * leaf module that bun test can load directly.
 *
 * Shape of the output:
 *
 *   <root> (88 files)
 *     agent_core/ (9 files)
 *       loop.py (8.4 KB)
 *     tools/ (22 files)
 *       built_in/ (19 files)
 *     main.py (11.2 KB)
 *
 * Folders come before files, each group in name order, so the same folder
 * always produces the same text. Every folder line says how many files sit
 * anywhere below it, which is what lets a model tell a 15,000-file dependency
 * folder from the 9 files of real code without opening either.
 *
 * Output is bounded twice: a cap on the entries listed in one folder, and a
 * line budget for the whole listing. The budget is handed out level by level
 * (every folder of one level before any folder of the next), so a big first
 * folder can never use up the lines the folders beside it need, and the top
 * level is always shown.
 */

export type FolderNode = {
  /** Subfolders by name. */
  readonly folders: Map<string, FolderNode>
  /** Files directly in this folder: name -> path below the root, '/'-joined. */
  readonly files: Map<string, string>
  /** Files anywhere below this folder. */
  fileCount: number
}

export type TreeEntry =
  | { kind: 'folder'; level: number; name: string; fileCount: number }
  | { kind: 'file'; level: number; name: string; path: string }
  | { kind: 'more'; level: number; folders: number; folderFiles: number; files: number }

export type TreeLimits = {
  /** Levels below the root to list. 1 lists only the root's own entries. */
  depth: number
  /** Most entries listed directly in the root folder. */
  rootEntries: number
  /** Most entries listed directly in any other folder. */
  folderEntries: number
  /** Most lines in the whole listing, "more" lines included. */
  maxLines: number
}

export type TreePlan = {
  entries: TreeEntry[]
  /** Folders within the depth that were left closed to stay inside maxLines. */
  closedForSpace: number
  /** Listed folders at the depth limit that hold files, shown closed. */
  closedAtDepth: number
  /** The first of those, '/'-joined below the root, to name in a hint. */
  firstClosedAtDepth?: string
}

function newNode(): FolderNode {
  return { folders: new Map(), files: new Map(), fileCount: 0 }
}

/**
 * Builds the folder tree from files given as path segments below the root.
 * Empty segment lists are skipped; a later duplicate of a file is ignored.
 */
export function buildFolderTree(
  paths: Iterable<readonly string[]>,
): FolderNode {
  const root = newNode()
  for (const segments of paths) {
    if (segments.length === 0) continue
    const name = segments[segments.length - 1]!
    let node = root
    const chain: FolderNode[] = [root]
    for (let i = 0; i < segments.length - 1; i++) {
      const part = segments[i]!
      let child = node.folders.get(part)
      if (!child) {
        child = newNode()
        node.folders.set(part, child)
      }
      node = child
      chain.push(node)
    }
    if (node.files.has(name)) continue
    node.files.set(name, segments.join('/'))
    for (const folder of chain) folder.fileCount++
  }
  return root
}

/**
 * Name order that is the same on every OS and locale: case-insensitive first,
 * then exact, so `README.md` and `readme.md` keep a fixed order too.
 */
export function compareNames(a: string, b: string): number {
  const la = a.toLowerCase()
  const lb = b.toLowerCase()
  if (la !== lb) return la < lb ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

type Child =
  | { kind: 'folder'; name: string; node: FolderNode }
  | { kind: 'file'; name: string; path: string }

function childrenOf(node: FolderNode): Child[] {
  const folders = [...node.folders.keys()].sort(compareNames)
  const files = [...node.files.keys()].sort(compareNames)
  return [
    ...folders.map(name => ({ kind: 'folder' as const, name, node: node.folders.get(name)! })),
    ...files.map(name => ({ kind: 'file' as const, name, path: node.files.get(name)! })),
  ]
}

/**
 * How many of a folder's `total` entries to list in `room` lines, at most
 * `cap`: all of them when they fit, else as many as fit beside the one
 * "... more" line that sums up the rest. 0 when not even that fits.
 */
function fitEntries(total: number, cap: number, room: number): number {
  if (total <= cap && total <= room) return total
  return Math.max(0, Math.min(cap, total, room - 1))
}

/**
 * Decides which entries to list. A folder is opened (its entries listed) when
 * it is within `depth` and the line budget still has room for it; otherwise
 * it stays one line with its file count.
 */
export function planFolderTree(root: FolderNode, limits: TreeLimits): TreePlan {
  const depth = Math.max(1, Math.floor(limits.depth))
  const shown = new Map<FolderNode, number>()
  let budget = Math.max(1, limits.maxLines)
  let closedForSpace = 0

  let level: FolderNode[] = [root]
  for (let d = 1; d <= depth && level.length > 0; d++) {
    const next: FolderNode[] = []
    for (let i = 0; i < level.length; i++) {
      const node = level[i]!
      const children = childrenOf(node)
      const cap = Math.max(1, node === root ? limits.rootEntries : limits.folderEntries)
      // An even share of what is left among the folders of this level still
      // waiting; what a small folder does not use passes to the next one.
      const room = Math.floor(budget / (level.length - i))
      const count = fitEntries(children.length, cap, room)
      if (count === 0 && children.length > 0) {
        closedForSpace++
        continue
      }
      shown.set(node, count)
      budget -= count + (count < children.length ? 1 : 0)
      for (const child of children.slice(0, count)) {
        if (child.kind === 'folder') next.push(child.node)
      }
    }
    level = next
  }

  const entries: TreeEntry[] = []
  let closedAtDepth = 0
  let firstClosedAtDepth: string | undefined
  const emit = (node: FolderNode, lvl: number, below: string): void => {
    const count = shown.get(node)
    if (count === undefined) return
    const children = childrenOf(node)
    for (const child of children.slice(0, count)) {
      if (child.kind === 'folder') {
        const path = below ? `${below}/${child.name}` : child.name
        entries.push({ kind: 'folder', level: lvl, name: child.name, fileCount: child.node.fileCount })
        // A folder at the depth limit is never opened, whatever room is left.
        if (lvl === depth && child.node.fileCount > 0) {
          closedAtDepth++
          firstClosedAtDepth ??= path
        }
        emit(child.node, lvl + 1, path)
      } else {
        entries.push({ kind: 'file', level: lvl, name: child.name, path: child.path })
      }
    }
    if (count < children.length) {
      let folders = 0
      let folderFiles = 0
      let files = 0
      for (const child of children.slice(count)) {
        if (child.kind === 'folder') {
          folders++
          folderFiles += child.node.fileCount
        } else {
          files++
        }
      }
      entries.push({ kind: 'more', level: lvl, folders, folderFiles, files })
    }
  }
  emit(root, 1, '')
  return {
    entries,
    closedForSpace,
    closedAtDepth,
    ...(firstClosedAtDepth !== undefined && { firstClosedAtDepth }),
  }
}

export type IgnoredPlaces = {
  /** Ignored folders (with a trailing '/') and files, most files first. */
  names: string[]
  /** Places beyond `names`. */
  more: number
}

/**
 * Where ignore files left things out. Each file a wider walk found that the
 * listing lacks is put in the shallowest folder that holds no listed file, so
 * a whole ignored tree (a dependency folder, a virtualenv) reads as one place
 * and an ignored file beside listed ones is its own place.
 */
export function findIgnoredPlaces(
  listed: Iterable<readonly string[]>,
  every: Iterable<readonly string[]>,
  max = 6,
): IgnoredPlaces {
  const listedFiles = new Set<string>()
  const listedFolders = new Set<string>()
  for (const segments of listed) {
    listedFiles.add(segments.join('/'))
    let folder = ''
    for (let i = 0; i < segments.length - 1; i++) {
      folder = i === 0 ? segments[0]! : `${folder}/${segments[i]}`
      listedFolders.add(folder)
    }
  }
  const places = new Map<string, { folder: boolean; files: number }>()
  for (const segments of every) {
    if (segments.length === 0 || listedFiles.has(segments.join('/'))) continue
    let place = ''
    let at = 0
    for (; at < segments.length; at++) {
      place = at === 0 ? segments[0]! : `${place}/${segments[at]}`
      if (!listedFolders.has(place)) break
    }
    const folder = at < segments.length - 1
    const seen = places.get(place)
    if (seen) {
      seen.files++
      seen.folder ||= folder
    } else {
      places.set(place, { folder, files: 1 })
    }
  }
  const ranked = [...places].sort(
    (a, b) => b[1].files - a[1].files || compareNames(a[0], b[0]),
  )
  return {
    names: ranked
      .slice(0, max)
      .map(([place, info]) => (info.folder ? `${place}/` : place)),
    more: Math.max(0, ranked.length - max),
  }
}

/** Paths of the files a plan lists, for looking up their sizes. */
export function listedFilePaths(plan: TreePlan): string[] {
  const paths: string[] = []
  for (const entry of plan.entries) {
    if (entry.kind === 'file') paths.push(entry.path)
  }
  return paths
}

function counted(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
}

/** 830 B, 1.2 KB, 12 KB, 4.1 MB: one decimal below 10, none above. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const shown = value < 10 ? value.toFixed(1) : Math.round(value).toString()
  return `${shown} ${units[unit]}`
}

function moreLine(entry: Extract<TreeEntry, { kind: 'more' }>): string {
  const parts: string[] = []
  if (entry.folders > 0) {
    parts.push(
      `${counted(entry.folders, 'more folder', 'more folders')} (${counted(entry.folderFiles, 'file', 'files')})`,
    )
  }
  if (entry.files > 0) parts.push(counted(entry.files, 'more file', 'more files'))
  return `... ${parts.join(' and ')}`
}

/**
 * The listing text. `rootLabel` heads it; `sizes` holds the byte size of the
 * listed files that could be measured (a file missing from it is listed
 * without a size). `notes` are complete lines placed after the header.
 */
export function renderFolderTree(
  rootLabel: string,
  root: FolderNode,
  plan: TreePlan,
  sizes: ReadonlyMap<string, number>,
  {
    complete,
    notes = [],
  }: { complete: boolean; notes?: readonly string[] },
): string {
  const total = `${root.fileCount.toLocaleString('en-US')}${complete ? '' : '+'}`
  const lines = [`${rootLabel} (${total} ${root.fileCount === 1 && complete ? 'file' : 'files'})`]
  lines.push(...notes)
  if (root.fileCount === 0) {
    lines.push('  (no files)')
  }
  for (const entry of plan.entries) {
    const indent = '  '.repeat(entry.level)
    if (entry.kind === 'folder') {
      lines.push(`${indent}${entry.name}/ (${counted(entry.fileCount, 'file', 'files')})`)
    } else if (entry.kind === 'file') {
      const size = sizes.get(entry.path)
      lines.push(size === undefined ? `${indent}${entry.name}` : `${indent}${entry.name} (${formatSize(size)})`)
    } else {
      lines.push(`${indent}${moreLine(entry)}`)
    }
  }
  return lines.join('\n')
}

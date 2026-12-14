import { beforeEach, describe, expect, test } from 'bun:test'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// The real glob.ts with a scripted ripgrep: the sorted listing times out (or
// finishes), and the unsorted walk streams a fixed list in chunks, can stall
// or fail, and records how it was called and where it was stopped. Real
// ripgrep runs in GrepTool.test.ts; this covers what follows a timeout, which
// a real tree would need minutes to produce.
const ripgrepScript = `
  export class RipgrepTimeoutError extends Error {
    constructor(message, partialResults) {
      super(message)
      this.name = 'RipgrepTimeoutError'
      this.partialResults = partialResults
    }
  }
  export const script = {}
  export function resetScript() {
    Object.assign(script, {
      sorted: 'timeout', walk: [], chunk: 7, stall: false, failWith: null,
      timeoutMs: 400, calls: [], stoppedAfter: null,
    })
  }
  resetScript()
  export const getRipgrepTimeoutMs = () => script.timeoutMs
  export const getRipgrepMajorVersion = async () => 14
  export async function ripGrep(args, target, signal, options) {
    const sorted = args.includes('--sort=modified')
    script.calls.push({ kind: sorted ? 'sorted' : 'buffered', args, target, options })
    if (!sorted) return []
    if (script.sorted === 'timeout') {
      throw new RipgrepTimeoutError('Ripgrep search timed out after 0.4 seconds.', [])
    }
    return script.sorted
  }
  export async function ripGrepStream(args, target, signal, onLines, options) {
    script.calls.push({ kind: 'stream', args, target, options })
    let sent = 0
    while (sent < script.walk.length) {
      if (signal.aborted) {
        script.stoppedAfter = sent
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      }
      onLines(script.walk.slice(sent, sent + script.chunk))
      sent += script.chunk
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    if (script.stall) await new Promise(() => {})
    if (script.failWith) throw new Error(script.failWith)
  }
`

async function loadGlob() {
  const stubs: Array<[RegExp, string, string]> = [
    // glob.ts's `./ripgrep.js` and this file's entry share one scripted module.
    [/^\.(?:\/src\/utils)?\/ripgrep\.js$/, 'ripgrep', ripgrepScript],
    [/tools\/GrepTool\/grepIgnore\.js$/, 'grepIgnore', 'export const getGrepIgnoreArgs = async () => []'],
    [/permissions\/filesystem\.js$/, 'permissions', `
      export const getFileReadIgnorePatterns = () => new Map();
      export const checkReadPermissionForTool = async (tool, input) => ({ behavior: 'allow', updatedInput: input });
    `],
    [/plugins\/orphanedPluginFilter\.js$/, 'plugins', 'export const getGlobExclusionsForPluginCache = async () => []'],
    [/^\.\/platform\.js$/, 'platform', `export const getPlatform = () => process.platform === 'win32' ? 'windows' : 'linux'`],
    // As in GrepTool.test.ts: the tool's UI, permissions, logging and
    // telemetry are replaced; nothing is initialized by a search.
    [/(?:^|\/)Tool\.js$/, 'tool', 'export const buildTool = definition => definition;'],
    [/(?:^|\/)cwd\.js$/, 'cwd', `export const getCwd = () => ${JSON.stringify(resolve(projectRoot, 'glob-test-root'))};`],
    [/(?:^|\/)errors\.js$/, 'errors', `export const isENOENT = error => error?.code === 'ENOENT'; export const getErrnoCode = error => error?.code; export const toError = error => error instanceof Error ? error : new Error(String(error));`],
    [/(?:^|\/)file\.js$/, 'file', `export const FILE_NOT_FOUND_CWD_NOTE = ''; export const suggestPathUnderCwd = async () => undefined;`],
    [/^\.\/UI\.js$/, 'ui', `
      export const getToolUseSummary = () => '';
      export const renderToolResultMessage = () => null;
      export const renderToolUseErrorMessage = () => null;
      export const renderToolUseMessage = () => null;
      export const userFacingName = () => 'Search';
    `],
    [/services\/analytics\/index\.js$/, 'analytics', 'export const logEvent = () => {};'],
    [/(?:^|\/)ink\.js$/, 'ink', 'export const Text = () => null;'],
    [/(?:^|\/)debug\.js$/, 'debug', 'export const logForDebugging = () => {}'],
    [/(?:^|\/)log\.js$/, 'log', 'export const logError = () => {}'],
    [/(?:^|\/)slowOperations\.js$/, 'slow', 'export const slowLogging = () => ({ [Symbol.dispose]() {} }); export const jsonStringify = JSON.stringify;'],
  ]
  const bundled = await build({
    stdin: {
      contents: `
        export { glob } from './src/utils/glob.ts';
        export { GlobTool } from './src/tools/GlobTool/GlobTool.ts';
        export { script, resetScript, RipgrepTimeoutError } from './src/utils/ripgrep.js';
      `,
      resolveDir: projectRoot,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.USER_TYPE': '"external"',
      'process.env.CLAUDE_CODE_GLOB_NO_IGNORE': 'undefined',
      'process.env.CLAUDE_CODE_GLOB_HIDDEN': 'undefined',
      // Modules that resolve files next to themselves need a file URL, not
      // the data: URL the bundle is imported from.
      'import.meta.url': JSON.stringify(pathToFileURL(join(projectRoot, 'src/utils/glob.ts')).href),
    },
    plugins: [{
      name: 'scripted-ripgrep',
      setup(builder) {
        for (const [filter, name, contents] of stubs) {
          builder.onResolve({ filter }, args => {
            if (args.importer.replaceAll('\\', '/').includes('/node_modules/')) return
            return { path: name, namespace: 'glob-test-stub' }
          })
          builder.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'glob-test-stub' }, () => ({ contents, loader: 'js', resolveDir: projectRoot }))
        }
      },
    }],
  })
  return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.text).toString('base64')}`)
}

const { glob, GlobTool, script, resetScript, RipgrepTimeoutError } = await loadGlob()
// Never created: the scripted walk lists names under it.
const root = resolve(projectRoot, 'glob-test-root')
const names = (count: number, prefix = 'f') =>
  Array.from({ length: count }, (_, i) => join(root, `${prefix}${i}.txt`))
const streamed = () => script.calls.some((call: { kind: string }) => call.kind === 'stream')

function run(
  pattern: string,
  { limit = 100, firstMatchesOnTimeout = true, includeIgnored = false, signal = new AbortController().signal } = {},
) {
  return glob(pattern, root, { limit, offset: 0 }, signal, {}, { includeIgnored, firstMatchesOnTimeout })
}

describe('Glob after the sorted listing times out', () => {
  beforeEach(() => resetScript())

  test('lists the first matches found, one past the page, and stops the walk there', async () => {
    script.walk = names(250)
    const result = await run('*.txt')
    expect(result.files).toEqual(names(100))
    expect(result.truncated).toBe(true)
    expect(result.unsorted).toEqual({ afterSeconds: 0.4, complete: false })
    expect(result.total).toBeUndefined()
    expect(result.shownEntries).toBeUndefined()
    expect(result.ignored).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(script.stoppedAfter).toBeLessThan(250)
    const sorted = script.calls.find((call: { kind: string }) => call.kind === 'sorted')
    const stream = script.calls.find((call: { kind: string }) => call.kind === 'stream')
    expect(stream.args).toEqual(sorted.args.filter((arg: string) => arg !== '--sort=modified'))
    expect(stream.target).toBe(root)
    expect(stream.options).toEqual({ globsRelativeToTarget: true })
  })

  test('a walk that reaches the end lists every match, with the total', async () => {
    script.walk = names(30)
    const result = await run('*.txt')
    expect(result.files).toEqual(names(30))
    expect(result.truncated).toBe(false)
    expect(result.unsorted).toEqual({ afterSeconds: 0.4, complete: true })
    expect(result.total).toBe(30)
  })

  test('a walk that reaches the end with nothing means no match', async () => {
    const result = await run('*.none')
    expect(result.files).toEqual([])
    expect(result.unsorted).toEqual({ afterSeconds: 0.4, complete: true })
    expect(result.total).toBe(0)
  })

  test('a walk that runs out of time keeps what it found, with no total', async () => {
    script.walk = names(10)
    script.stall = true
    const started = Date.now()
    const result = await run('*.txt')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.files).toEqual(names(10))
    expect(result.truncated).toBe(false)
    expect(result.unsorted).toEqual({ afterSeconds: 0.4, complete: false })
    expect(result.total).toBeUndefined()
  })

  test('nothing found in time keeps the timeout error', async () => {
    script.stall = true
    await expect(run('*.txt')).rejects.toBeInstanceOf(RipgrepTimeoutError)
  })

  test('a failed walk keeps what it found, and a failed empty one the timeout error', async () => {
    script.walk = names(5)
    script.failWith = 'ripgrep exited with code 2'
    const result = await run('*.txt')
    expect(result.files).toEqual(names(5))
    expect(result.unsorted).toEqual({ afterSeconds: 0.4, complete: false })
    script.walk = []
    await expect(run('*.txt')).rejects.toBeInstanceOf(RipgrepTimeoutError)
  })

  test('relative paths from the walk come back under the search folder', async () => {
    script.walk = ['a.txt', join('sub', 'b.txt')]
    const result = await run('*.txt')
    expect(result.files).toEqual([join(root, 'a.txt'), join(root, 'sub', 'b.txt')])
    expect(result.files.every((path: string) => isAbsolute(path))).toBe(true)
  })

  test('a listing that includes ignored files answers the same way', async () => {
    script.walk = names(3)
    const result = await run('src/*.txt', { includeIgnored: true })
    expect(result.files).toEqual(names(3))
    expect(result.unsorted).toEqual({ afterSeconds: 0.4, complete: true })
  })

  test('a path pattern, which needs two whole walks, keeps the timeout error', async () => {
    script.walk = names(3)
    await expect(run('src/*.txt')).rejects.toBeInstanceOf(RipgrepTimeoutError)
    expect(streamed()).toBe(false)
  })

  test('callers that did not opt in keep the timeout error', async () => {
    script.walk = names(3)
    await expect(run('*.txt', { firstMatchesOnTimeout: false })).rejects.toBeInstanceOf(RipgrepTimeoutError)
    expect(streamed()).toBe(false)
  })

  test('a cancelled search is never answered from the walk', async () => {
    const before = new AbortController()
    before.abort()
    script.walk = names(3)
    await expect(run('*.txt', { signal: before.signal })).rejects.toBeInstanceOf(RipgrepTimeoutError)
    expect(streamed()).toBe(false)

    resetScript()
    const during = new AbortController()
    script.walk = names(3)
    script.stall = true
    const pending = run('*.txt', { signal: during.signal })
    setTimeout(() => during.abort(), 20)
    const error = await pending.then(() => null, (caught: unknown) => caught)
    expect((error as Error | null)?.name).toBe('AbortError')
  })

  test('the Glob tool opts in, and its result says first what it shows', async () => {
    script.walk = names(150)
    const { data } = await GlobTool.call(
      { pattern: '*.txt', path: root },
      { abortController: new AbortController(), getAppState: () => ({ toolPermissionContext: {} }) },
    )
    expect(data.numFiles).toBe(100)
    expect(data.truncated).toBe(true)
    expect(data.unsorted).toEqual({ afterSeconds: 0.4, complete: false })
    const lines = GlobTool.mapToolResultToToolResultBlockParam(data, 'id').content.split('\n')
    expect(lines[0]).toBe('(Showing the first 100 matches found, in no particular order: sorting by modification time did not finish within 0.4 seconds, and more files match. Pass `path` to search one folder, or use a more specific pattern.)')
    expect(lines).toHaveLength(101)
  })

  test('a sorted listing that finishes is unchanged', async () => {
    script.sorted = names(3, 'sorted')
    script.walk = names(3)
    const result = await run('*.txt')
    expect(result.files).toEqual(names(3, 'sorted'))
    expect(result.total).toBe(3)
    expect(result.unsorted).toBeUndefined()
    expect(streamed()).toBe(false)
  })
})

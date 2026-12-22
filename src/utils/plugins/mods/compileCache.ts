import { createHash } from 'crypto'
import { mkdir, readdir, readFile, realpath, rm, stat } from 'fs/promises'
import { join } from 'path'
import { atomicReplaceTextFile } from '../../atomicFile.js'
import { logForDebugging } from '../../debug.js'
import { getPluginsDirectory } from '../pluginDirectories.js'
import type { CompiledMod, ModLink } from './compiler.js'
import { resolveModFile, resolveNamedFile } from './modFiles.js'

declare const MACRO: { VERSION: string; BUILD_TIME: string }

/** Another build may compile a module differently, or accept another one. */
const build = () => `${MACRO.VERSION}+${MACRO.BUILD_TIME}`
/** An entry nothing rewrote for this long goes when another is written. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000

type Entry = { build: string; root: string; entry: string; compiled: CompiledMod; links: ModLink[] }

const directory = () => join(getPluginsDirectory(), 'compiled-mods')

/** Whether an entry is what compiling now would give: every source as it was,
 * and every import still naming the file it named. */
async function isCurrent(cached: Entry): Promise<boolean> {
  const hash = createHash('sha256')
  // In the order the compiler read them, as its digest was made.
  const paths = Object.keys(cached.compiled.files)
  for (const source of await Promise.all(paths.map(path => readFile(path, 'utf8').then(text => ({ path, text })))))
    hash.update(source.path).update('\0').update(source.text)
  if (hash.digest('hex') !== cached.compiled.digest) return false
  const targets = await Promise.all(cached.links.map(link =>
    link.kind === 'import' ? resolveModFile(link.from) : resolveNamedFile(link.from)))
  return targets.every((target, index) => target === cached.links[index]!.to)
}

async function readEntry(path: string, root: string, entry: string): Promise<CompiledMod | undefined> {
  try {
    const cached = JSON.parse(await readFile(path, 'utf8')) as Entry
    if (cached.build !== build() || cached.root !== root || cached.entry !== entry) return undefined
    return (await isCurrent(cached)) ? cached.compiled : undefined
  } catch {
    // Not cached, half a file, or a source that is gone: compiled anew.
    return undefined
  }
}

async function writeEntry(path: string, value: Entry): Promise<void> {
  try {
    await mkdir(directory(), { recursive: true })
    await atomicReplaceTextFile(path, JSON.stringify(value))
    for (const name of await readdir(directory())) {
      const other = join(directory(), name)
      if (other === path) continue
      const info = await stat(other).catch(() => undefined)
      if (info && Date.now() - info.mtimeMs > KEEP_MS) await rm(other, { force: true })
    }
  } catch (error) {
    // A read-only or full disk costs the next start a compile, nothing else.
    logForDebugging(`compiled mod not cached: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * A hooks module compiled, from the last compile of the same sources where
 * there is one: loading the TypeScript compiler alone takes longer than
 * starting the session.
 */
export async function loadCompiledMod(root: string, entry: string): Promise<CompiledMod> {
  const canonical = await realpath(root)
  const path = join(directory(), `${createHash('sha256').update(canonical).update('\0').update(entry).digest('hex').slice(0, 32)}.json`)
  const cached = await readEntry(path, canonical, entry)
  if (cached) return cached
  const links: ModLink[] = []
  const { compileMod } = await import('./compiler.js')
  const compiled = await compileMod(root, entry, links)
  await writeEntry(path, { build: build(), root: canonical, entry, compiled, links })
  return compiled
}

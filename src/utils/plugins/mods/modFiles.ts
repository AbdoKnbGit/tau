import { realpath, stat } from 'fs/promises'
import { extname, resolve } from 'path'

/** The suffixes a hooks module and the files it imports may have, in the
 * order an import that names none is tried. */
export const MOD_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
/** TypeScript sources commonly import the name they are emitted under. */
const EMITTED_AS: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
}

const isFile = async (path: string) => {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

/** The file a relative import names: as written, under the TypeScript name it
 * is emitted from, with a suffix added, or a folder's index. */
export async function resolveModFile(requested: string): Promise<string | undefined> {
  const suffix = extname(requested)
  const stem = requested.slice(0, requested.length - suffix.length)
  const candidates = [
    requested,
    ...(EMITTED_AS[suffix] ?? []).map(other => stem + other),
    ...MOD_EXTENSIONS.map(other => requested + other),
    ...MOD_EXTENSIONS.map(other => resolve(requested, 'index' + other)),
  ]
  for (const candidate of candidates) if (await isFile(candidate)) return realpath(candidate)
  return undefined
}

/** The file named exactly so, links followed, or undefined. */
export const resolveNamedFile = async (path: string): Promise<string | undefined> =>
  (await isFile(path)) ? realpath(path) : undefined

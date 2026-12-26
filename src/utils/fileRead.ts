/**
 * Sync file-read path, extracted from file.ts.
 *
 * file.ts sits in the settings SCC via log.ts → types/logs.ts → types/message.ts →
 * Tool.ts → commands.ts → … Anything that needs readFileSync from file.ts
 * pulls in the whole chain. This leaf imports only fileEncoding, fsOperations
 * and debug, all of which terminate in Node builtins.
 */

import { logForDebugging } from './debug.js'
import { decodeFileBytes, type FileEncoding } from './fileEncoding.js'
import { getFsImplementation, safeResolvePath } from './fsOperations.js'

export type LineEndingType = 'CRLF' | 'LF'

export function detectLineEndingsForString(content: string): LineEndingType {
  let crlfCount = 0
  let lfCount = 0

  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') {
        crlfCount++
      } else {
        lfCount++
      }
    }
  }

  return crlfCount > lfCount ? 'CRLF' : 'LF'
}

/**
 * Like readFileSync but also returns the detected encoding and original line
 * ending style in one filesystem pass, for callers writing the file back (e.g.
 * FileEditTool).
 */
export function readFileSyncWithMetadata(filePath: string): {
  content: string
  encoding: FileEncoding
  lineEndings: LineEndingType
  /** Exact full-file signal used when byte-identical replacement matters. */
  hasCRLF: boolean
} {
  const fs = getFsImplementation()
  const { resolvedPath, isSymlink } = safeResolvePath(fs, filePath)

  if (isSymlink) {
    logForDebugging(`Reading through symlink: ${filePath} -> ${resolvedPath}`)
  }

  const { text: raw, encoding } = decodeFileBytes(
    fs.readFileBytesSync(resolvedPath),
  )
  // Detect line endings from the raw head before CRLF normalization erases
  // the distinction.
  const lineEndings = detectLineEndingsForString(raw.slice(0, 4096))
  const hasCRLF = raw.includes('\r\n')
  return {
    content: raw.replaceAll('\r\n', '\n'),
    encoding,
    lineEndings,
    hasCRLF,
  }
}

export function readFileSync(filePath: string): string {
  return readFileSyncWithMetadata(filePath).content
}

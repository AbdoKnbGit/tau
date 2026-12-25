import { readFile } from 'fs/promises'
import { join } from 'path'
import type { LocalCommandResult } from '../../types/command.js'

export const TAU_CHANGELOG_URL =
  'https://github.com/AbdoKnbGit/tau/blob/master/CHANGELOG.md'

/**
 * The newest release in a changelog written as Tau's is (`## v0.92.46
 * (2026-11-19)` headings, newest first, `- ` bullets), as `Version …:` and `·`
 * lines, or '' when it holds none.
 *
 * One release only: a local command's output joins the conversation the model
 * reads on the next turn, so the whole history would be paid for on every
 * later request.
 */
export function formatNewestTauRelease(changelog: string): string {
  for (const section of changelog.split(/^## /m).slice(1)) {
    const [heading = '', ...lines] = section.split('\n')
    const notes = lines
      .map(line => line.trim())
      .filter(line => line.startsWith('- ') && line.length > 2)
      .map(line => `· ${line.slice(2).trim()}`)
    const version = heading.trim().replace(/^v(?=\d)/, '')
    if (version && notes.length > 0) {
      return `Version ${version}:\n${notes.join('\n')}`
    }
  }
  return ''
}

/** The CHANGELOG.md shipped beside the running build, read from disk only. */
async function readPackagedChangelog(): Promise<string> {
  const root = (
    globalThis as typeof globalThis & { __TAU_PACKAGE_ROOT__?: unknown }
  ).__TAU_PACKAGE_ROOT__
  if (typeof root !== 'string' || !root) return ''
  try {
    return await readFile(join(root, 'CHANGELOG.md'), 'utf8')
  } catch {
    // An install without the file still gets the link below.
    return ''
  }
}

export async function getReleaseNotesText(): Promise<string> {
  const notes = formatNewestTauRelease(await readPackagedChangelog())
  return notes
    ? `${notes}\n\nFull changelog: ${TAU_CHANGELOG_URL}`
    : `See the full changelog at: ${TAU_CHANGELOG_URL}`
}

export async function call(): Promise<LocalCommandResult> {
  return { type: 'text', value: await getReleaseNotesText() }
}

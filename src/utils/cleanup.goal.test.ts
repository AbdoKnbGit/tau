/**
 * What a session saves next to its transcript (<project>/<session>/goal.json
 * and opening.json) ages out with the session: an old file is removed together
 * with its emptied directory, a recent one stays.
 *
 * Run via: bun run src/utils/cleanup.goal.test.ts
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const configDir = mkdtempSync(join(tmpdir(), 'tau-goal-cleanup-'))
process.env.CLAUDE_CONFIG_DIR = configDir

const { cleanupOldSessionFiles } = await import('./cleanup.js')

let failed = 0
function check(cond: unknown, msg: string): void {
  if (cond) {
    console.log(`  ok  ${msg}`)
  } else {
    failed++
    console.log(`  FAIL ${msg}`)
  }
}

const project = join(configDir, 'projects', '-fixture-project')
const oldSession = join(project, '11111111-1111-4111-8111-111111111111')
const newSession = join(project, '22222222-2222-4222-8222-222222222222')
for (const dir of [oldSession, newSession]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'goal.json'), '{}')
  writeFileSync(join(dir, 'opening.json'), '{}')
}
const longAgo = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000)
utimesSync(join(oldSession, 'goal.json'), longAgo, longAgo)
utimesSync(join(oldSession, 'opening.json'), longAgo, longAgo)

const result = await cleanupOldSessionFiles()

check(!existsSync(join(oldSession, 'goal.json')), 'an old saved goal is removed')
check(!existsSync(join(oldSession, 'opening.json')), 'an old saved opening is removed')
check(!existsSync(oldSession), 'and the emptied session directory with them')
check(existsSync(join(newSession, 'goal.json')), 'a recent saved goal stays')
check(existsSync(join(newSession, 'opening.json')), 'a recent saved opening stays')
check(result.errors === 0, `no cleanup errors (got ${result.errors})`)

rmSync(configDir, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)

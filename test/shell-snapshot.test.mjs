import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// Before the first shell command Tau saves what the user's start files set up, and every command reads that.
// Run `npm run build` first. bash on every system: 3.2 on macOS, Git Bash on Windows.
const windows = process.platform === 'win32'
const folder = mkdtempSync(join(realpathSync(tmpdir()), 'tau-shell-'))
process.env.DISABLE_TELEMETRY = '1'
delete process.env.CLAUDE_CODE_DONT_INHERIT_ENV
const tau = await loadMcpRuntime({
  paths: ['src/utils/bash/ShellSnapshot.ts', 'src/utils/cleanupRegistry.ts', 'src/utils/windowsPaths.ts'],
  exports: ['createAndSaveSnapshot', 'runCleanupFunctions', 'findGitBashPath'],
})
const bash = windows ? tau.findGitBashPath() : '/bin/bash'
const needsBash = { skip: !(bash && existsSync(bash)) && 'no bash here' }
const pids = new Set()
after(() => {
  for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch {}
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

/** A home folder with these start files, in use from now on. */
function home(name, files) {
  const path = join(folder, name)
  mkdirSync(path, { recursive: true })
  for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text)
  Object.assign(process.env, { HOME: path, USERPROFILE: path, CLAUDE_CONFIG_DIR: join(path, 'config') })
  const saved = join(path, 'config', 'shell-snapshots')
  return {
    path,
    left: () => (existsSync(saved) ? readdirSync(saved) : []),
    /** A crowded test machine can need longer than Tau waits. */
    async save() {
      for (let attempt = 1; ; attempt++) {
        const file = await tau.createAndSaveSnapshot(bash)
        if (file || attempt === 3) return file
      }
    },
  }
}
/** Node 20 on Windows still shows a removed file until every program has let go of it. */
async function leftNothing(at) {
  for (let i = 0; i < 100 && at.left().length; i++) await pause(50)
  assert.deepEqual(at.left(), [])
}
const posix = path => path.replaceAll('\\', '/')
function run(script, env = {}) {
  const { stdout, stderr } = spawnSync(bash, ['-c', script], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } })
  return stdout + stderr
}

const FUNCTIONS = String.raw`IFS=:
set -o noclobber
quotes() { echo "it's \"fine\" \$HOME \`x\` \\ \\\\ ${'${1:-'}'a b'}"; }
here() {
  cat <<'DONE'
}
eval 'not run' \0 %s %q
DONE
}
languages() { printf '%s\n' "größe 漢字 🎉 ñ" $'tab\there\e[0m'; }
ns::name() { echo ns; }
dash-name() { echo dash; }
dot.name() { echo dot; }
__kept() { echo kept; }
empty_lines() {

  echo "one

two"

}
redirected() { echo x; } > /dev/null 2>&1
subshell() (
  cd / && pwd
)
loop() { for ((i = 0; i < 2; i++)); do case $i in 0) echo zero ;; *) echo other ;; esac; done; }
percent() { printf '%d%%\n' 5; }
_left_out() { echo completion; }
alias hi='echo "hi there"'
alias quoted='echo "it'\''s"'
`
const NAMES = ['quotes', 'here', 'languages', 'ns::name', 'dash-name', 'dot.name', '__kept', 'empty_lines', 'redirected', 'subshell', 'loop', 'percent']

test('a command gets the functions, aliases and options of the start files', needsBash, async () => {
  const at = home('functions', { '.bashrc': FUNCTIONS })
  const file = await at.save()
  assert.ok(file, 'nothing was saved')
  assert.equal(at.left().length, 1, `${at.left()}`)

  const show = NAMES.map(name => `declare -f -- '${name}'; '${name}'`).join('\n')
  const wanted = run(`source '${posix(join(at.path, '.bashrc'))}'\n${show}`)
  assert.match(wanted, /größe 漢字 🎉 ñ/)
  assert.equal(run(`source '${posix(file)}'\n${show}`), wanted)
  assert.equal(run(`source '${posix(file)}'\nhi\nquoted`), "hi there\nit's\n")
  assert.match(run(`source '${posix(file)}'\n_left_out`), /not found/)

  const lines = readFileSync(file, 'utf8').split('\n')
  assert.ok(lines.includes('set -o noclobber'))
  assert.ok(!lines.includes('set -o onecmd'), 'scripts would end after one command')
  assert.ok(lines.filter(line => line.startsWith('eval ')).every(line => /^[\x20-\x7e]*$/.test(line)), 'every locale reads plain ASCII')
})

test('a start file that locks the language setting loses nothing', needsBash, async () => {
  const at = home('locked', { '.bashrc': "readonly LC_ALL\nhello() { echo 'größe'; }\n" })
  const file = await at.save()
  assert.ok(file, 'nothing was saved')
  assert.equal(run(`source '${posix(file)}'\nhello`), 'größe\n')
})

test('hundreds of functions fit in the time there is', needsBash, async () => {
  const all = Array.from({ length: 400 }, (_, i) => `f${i}() { echo "number ${i}"; }`)
  const at = home('many', { '.bashrc': all.join('\n') + '\n' })
  const file = await at.save()
  assert.ok(file, 'nothing was saved')
  assert.equal(run(`source '${posix(file)}'\nf0; f199; f399; declare -F | grep -c ' f[0-9]*$'`), 'number 0\nnumber 199\nnumber 399\n400\n')
})

test('a command finds its programs, also with a very long PATH, and lists plain names', needsBash, async () => {
  const at = home('path', { '.bashrc': '' })
  const before = process.env.PATH
  // More than Git Bash takes in one argument (8,186 characters).
  process.env.PATH += delimiter + Array.from({ length: 300 }, (_, i) => join(folder, `nothing-${i}`)).join(delimiter)
  let file
  try { file = await at.save() } finally { process.env.PATH = before }
  assert.ok(file, 'nothing was saved')
  assert.match(readFileSync(file, 'utf8'), /export PATH=.*nothing-299/)
  mkdirSync(join(at.path, 'list', 'inner'), { recursive: true })
  writeFileSync(join(at.path, 'list', 'run.sh'), '#!/bin/sh\n')
  assert.equal(run(`source '${posix(file)}'\nls '${posix(join(at.path, 'list'))}' | grep -v nothing`), 'inner\nrun.sh\n')
})

test('a program that a start file leaves running holds nothing up', needsBash, async () => {
  const at = home('background', { '.bashrc': 'there() { echo yes; }\n', '.bash_profile': 'sleep 25 &\n' })
  const file = await at.save()
  assert.ok(file, 'nothing was saved')
  assert.equal(run(`source '${posix(file)}'\nthere`), 'yes\n')
})

// A start file that says which process it runs in, and one that never ends.
const SAYS_PID = 'if [ -r /proc/$$/winpid ]; then cat /proc/$$/winpid; else echo $$; fi > "$HOME/pid"\n'
const HANGING = SAYS_PID + 'sleep 90\n'
async function shellOf(at) {
  for (let i = 0; i < 400; i++) {
    const pid = existsSync(join(at.path, 'pid')) && Number(readFileSync(join(at.path, 'pid'), 'utf8'))
    if (pid) return pids.add(pid), pid
    await pause(50)
  }
  throw new Error('the shell did not start')
}
async function ended(pid) {
  for (let i = 0; i < 400; i++) {
    try { process.kill(pid, 0) } catch { return pids.delete(pid), true }
    await pause(50)
  }
  return false
}

test('closing Tau while the shell is being saved ends that shell', needsBash, async () => {
  const at = home('closing', { '.bashrc': HANGING })
  let answered = false
  void tau.createAndSaveSnapshot(bash).then(() => { answered = true })
  const pid = await shellOf(at)
  await tau.runCleanupFunctions()
  assert.ok(await ended(pid), `shell ${pid} went on without Tau`)
  await leftNothing(at)
  await pause(300)
  assert.equal(answered, false, 'the waiting command would have started while Tau closes')
})

test('a shell that is nearly done when Tau closes may finish, and nothing of it stays', needsBash, async () => {
  // A crowded test machine can need longer than Tau waits.
  for (let attempt = 1; ; attempt++) {
    const at = home(`nearly-done-${attempt}`, { '.bashrc': SAYS_PID + 'sleep 0.4\necho > "$HOME/finished"\n' })
    void tau.createAndSaveSnapshot(bash)
    const pid = await shellOf(at)
    await tau.runCleanupFunctions()
    assert.ok(await ended(pid), `shell ${pid} went on without Tau`)
    await leftNothing(at)
    if (existsSync(join(at.path, 'finished'))) return
    assert.ok(attempt < 3, 'it was ended in the middle')
  }
})

test('a Windows too busy to end the shell in time still ends it', { skip: needsBash.skip || (!windows && 'Windows only') }, async () => {
  const at = home('busy', { '.bashrc': HANGING })
  const { spawn } = childProcess
  const spawnLate = (file, ...rest) => {
    if (!/taskkill/i.test(file)) return spawn(file, ...rest)
    setTimeout(() => spawn(file, ...rest), 2500)
    return new EventEmitter()
  }
  const use = start => { childProcess.spawn = start; syncBuiltinESMExports() }
  use(spawnLate)
  try {
    void tau.createAndSaveSnapshot(bash)
    const pid = await shellOf(at)
    await tau.runCleanupFunctions()
    assert.ok(await ended(pid), `shell ${pid} went on without Tau`)
  } finally {
    use(spawn)
  }
})

test('closing Tau at once starts no shell', needsBash, async () => {
  const at = home('at-once', { '.bashrc': HANGING })
  let answered = false
  void tau.createAndSaveSnapshot(bash).then(() => { answered = true })
  await tau.runCleanupFunctions()
  await pause(1500)
  assert.equal(existsSync(join(at.path, 'pid')), false, 'a shell was started')
  await leftNothing(at)
  assert.equal(answered, false)
})

test('a start file that never ends is given up, and its shell ended', needsBash, async () => {
  const at = home('hanging', { '.bashrc': HANGING })
  const started = Date.now()
  const saving = tau.createAndSaveSnapshot(bash)
  const pid = await shellOf(at)
  assert.equal(await saving, undefined)
  assert.ok(Date.now() - started < 20_000, `${Date.now() - started} ms`)
  assert.ok(await ended(pid), `shell ${pid} went on`)
  await leftNothing(at)
})

test('a shell that is not there fails quietly', async () => {
  const at = home('missing', { '.bashrc': '' })
  assert.equal(await tau.createAndSaveSnapshot(join(folder, 'no', 'bash')), undefined)
  await leftNothing(at)
})

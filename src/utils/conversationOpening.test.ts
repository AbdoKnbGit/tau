/**
 * What a conversation opened with (git status, instructions, date, environment)
 * is kept next to its transcript and used again when it is opened again, so the
 * front of its requests stays the same. What changed since is told as a reminder.
 *
 * Run via: bun run src/utils/conversationOpening.test.ts
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const configDir = mkdtempSync(join(tmpdir(), 'tau-opening-'))
process.env.CLAUDE_CONFIG_DIR = configDir
process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
delete process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS
delete process.env.CLAUDE_CODE_SIMPLE

const { getOriginalCwd, getSystemPromptSectionCache, setLastEmittedDate, setOriginalCwd } = await import(
  '../bootstrap/state.js'
)
const { getToolSchemaCache } = await import('./toolSchemaCache.js')
const { getTranscriptPath } = await import('./sessionStorage.js')
const { getDateChangeAttachments } = await import('./attachments.js')
const {
  currentContext,
  describeOpeningChange,
  forgetOpening,
  holdOpening,
  keepCommitModel,
  keepSystemContext,
  keepUserContext,
  keptEnvironment,
  OPENING_FILE_NAME,
  saveOpening,
  takeOpening,
  wasOpenedAgain,
} = await import('./conversationOpening.js')

let failed = 0
function check(name: string, condition: unknown): void {
  if (condition) {
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}`)
  }
}

const status = (files: string, commits = 'aaa first') =>
  [
    'This is the git status at the start of the conversation.',
    'Current branch: main',
    `Status:\n${files}`,
    `Recent commits:\n${commits}`,
  ].join('\n\n')
const before = {
  user: { claudeMd: 'Contents of C:\\p\\CLAUDE.md:\n\nBe brief.', currentDate: "Today's date is 2026-12-28." },
  system: { gitStatus: status('(clean)') },
}
const now = {
  user: { claudeMd: 'Contents of C:\\p\\CLAUDE.md:\n\nBe long.', currentDate: "Today's date is 2026-12-29." },
  system: { gitStatus: status('?? new.txt') },
}

const sections = getSystemPromptSectionCache()
const environmentOf = (model: string) => `# Environment\n - Platform: win32\n - You are powered by the model ${model}.`
const prompt = ['You are Tau.', environmentOf('one')]

console.log('saving')
const transcript = getTranscriptPath()
const file = join(transcript.replace(/\.jsonl$/, ''), OPENING_FILE_NAME)
const saved = () => JSON.parse(readFileSync(file, 'utf8'))
sections.set('language', 'You are Tau.')
sections.set('env_info_simple', environmentOf('one'))
keepCommitModel('one')
saveOpening(prompt, before.user, before.system, 'one')
check('is written next to the transcript', existsSync(file))
const opened = {
  cwd: getOriginalCwd(),
  ...before.user,
  ...before.system,
  model: 'one',
  environment: { env_info_simple: environmentOf('one') },
  commitModel: 'one',
}
check('with everything the conversation opened with', JSON.stringify(saved()) === JSON.stringify(opened))
sections.clear()
saveOpening(prompt, before.user, before.system, 'one')
check('also when the section cache was cleared in the middle of a turn', JSON.stringify(saved()) === JSON.stringify(opened))
sections.set('env_info_simple', environmentOf('two'))
saveOpening(['You are a pirate.'], before.user, before.system, 'one')
check('no environment when the prompt that is sent has none', JSON.stringify(saved().environment) === '{}')
sections.set('env_info_simple', environmentOf('one'))
saveOpening(prompt, before.user, before.system, 'one')

console.log('opening again')
check('a new conversation was not opened again', !wasOpenedAgain())
holdOpening(transcript)
check('an earlier one was', wasOpenedAgain())
const user = keepUserContext(takeOpening('user'), now.user)
const system = keepSystemContext(takeOpening('system'), now.system)
check('it keeps the instructions and date', JSON.stringify(user) === JSON.stringify(before.user))
check('it keeps the git status', JSON.stringify(system) === JSON.stringify(before.system))
check('the current instructions stay known', currentContext(user) === now.user)
check('the current git status stays known', currentContext(system).gitStatus === now.system.gitStatus)
check('a later read (after a compaction) gets the current ones', keepUserContext(takeOpening('user'), now.user) === now.user)
check('a context that is current stays itself', currentContext(now.user) === now.user)

holdOpening(transcript)
const same = { ...before.user }
check('nothing changed: the context is simply the current one', keepUserContext(takeOpening('user'), same) === same)
check('no git status now (switched off, or no repository): none is brought back', JSON.stringify(keepSystemContext(takeOpening('system'), {})) === '{}')
const { gitStatus: _gitStatus, ...withoutRepository } = opened
writeFileSync(file, JSON.stringify(withoutRepository))
holdOpening(transcript)
const later = keepSystemContext(takeOpening('system'), now.system)
check('a repository since then: still no git status in front, and the current one stays known', JSON.stringify(later) === '{}' && currentContext(later) === now.system)
writeFileSync(file, JSON.stringify(opened))

process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS = '1'
holdOpening(transcript)
check('reminders off: the current instructions, since a change could not be told', keepUserContext(takeOpening('user'), now.user) === now.user)
check('reminders off: still the earlier git status, a snapshot by its own words', keepSystemContext(takeOpening('system'), now.system).gitStatus === before.system.gitStatus)
delete process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS

const folder = getOriginalCwd()
setOriginalCwd(join(folder, 'elsewhere'))
holdOpening(transcript)
check('opened in another folder: nothing is taken over', takeOpening('user') === undefined && keptEnvironment('env_info_simple', 'one') === undefined)
setOriginalCwd(folder)

const cwd = JSON.stringify(folder)
for (const [name, text] of [['broken', '{"cwd":'], ['of another shape', '{"cwd":1}'], ['of another shape inside', `{"cwd":${cwd},"environment":{"env_info_simple":1}}`], ['empty', 'null']] as const) {
  writeFileSync(file, text)
  holdOpening(transcript)
  check(`a file that is ${name} counts as none`, takeOpening('user') === undefined && keptEnvironment('env_info_simple', 'one') === undefined)
}
holdOpening(join(configDir, 'projects', 'p', 'older.jsonl'))
check('a conversation without the file opens as before', wasOpenedAgain() && takeOpening('system') === undefined)
forgetOpening()
check('/clear starts a new conversation', !wasOpenedAgain())

console.log('texts that name the model')
const tools = getToolSchemaCache()
const newProcess = () => {
  forgetOpening()
  sections.clear()
  tools.clear()
}
// A conversation that began on one and was switched to two with /model.
writeFileSync(file, JSON.stringify({ ...opened, model: 'two' }))
newProcess()
sections.set('env_info_simple', environmentOf('two'))
sections.set('language', 'You are Tau.')
holdOpening(transcript)
check('what this process composed before is dropped, the other sections stay', JSON.stringify([...sections.keys()]) === '["language"]')
check('the environment goes on naming the first model', keptEnvironment('env_info_simple', 'two') === environmentOf('one'))
check('another section has none', keptEnvironment('env_info_cheap', 'two') === undefined)
check('so does the text of the Bash tool', keepCommitModel('two') === 'one')
sections.set('env_info_simple', environmentOf('one'))
saveOpening(prompt, now.user, now.system, 'two')
check('and both are saved like this again', JSON.stringify(saved()) === JSON.stringify({ ...opened, ...now.user, ...now.system, model: 'two' }))
check('a third model has no cache to keep: the current texts', keptEnvironment('env_info_simple', 'three') === undefined && keepCommitModel('three') === 'three')
process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS = '1'
check('reminders off: the current environment, since a change could not be told', keptEnvironment('env_info_simple', 'two') === undefined)
delete process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS
const bash = () => tools.has('Bash') && tools.has('Read')
const open = (commitModel?: string) => {
  writeFileSync(file, JSON.stringify({ ...opened, commitModel }))
  tools.set('Bash', {} as never)
  tools.set('Read', {} as never)
  holdOpening(transcript)
}
open('three')
check('the same model in the tool text: it stays', bash())
open('one')
check('another one, for a conversation resumed inside this process: only that text is written anew', !tools.has('Bash') && tools.has('Read'))
keepCommitModel('one')
open()
check('a conversation from before this was kept: the current model', !tools.has('Bash') && keepCommitModel('one') === 'one')
forgetOpening()

console.log('telling what changed')
const git = describeOpeningChange({ ...before.system }, { ...now.system })
check('git: only the parts that differ', git.endsWith('\n\nStatus:\n?? new.txt') && !git.includes('Recent commits') && !git.includes('Current branch'))
const long = (rule: string) =>
  `Rules:\n\nContents of /a/CLAUDE.md:\n\none\ntwo\nthree\n\nContents of /b/MEMORY.md:\n\n${rule}\nfour\nfive\nsix\nseven\neight`
const lines = describeOpeningChange({ claudeMd: long('old rule') }, { claudeMd: long('new rule') })
check('instructions: the changed lines, under their file', lines.endsWith('Contents of /b/MEMORY.md:\n \n-old rule\n+new rule\n four'))
const rewritten = describeOpeningChange({ claudeMd: 'a\nb\nc' }, { claudeMd: 'x\ny\nz' })
check('instructions: all of them when that is shorter than the changes', rewritten.endsWith('in place of the earlier ones:\n\nx\ny\nz'))
check('instructions: gone', /no longer applies\.$/.test(describeOpeningChange({ claudeMd: 'a' }, { claudeMd: '' })))
const environment = describeOpeningChange({ environment: environmentOf('one') }, { environment: environmentOf('two') })
check('environment: the changed lines', environment.endsWith('"+" is new):\n\n  - Platform: win32\n- - You are powered by the model one.\n+ - You are powered by the model two.'))
check('special characters survive', describeOpeningChange({ claudeMd: `${long('$1 & $&')}` }, { claudeMd: `${long('$2 & $&')}` }).includes('+$2 & $&'))

console.log('the date')
const said = (newDate: string) => [{ type: 'attachment', attachment: { type: 'date_change', newDate } }] as never
process.env.CLAUDE_CODE_OVERRIDE_DATE = '2026-12-29'
const first = (messages: never, promptDate?: string) => {
  setLastEmittedDate(null)
  return JSON.stringify(getDateChangeAttachments(messages, promptDate))
}
const today = '[{"type":"date_change","newDate":"2026-12-29"}]'
check('a new conversation is told nothing', first([] as never) === '[]')
check('opened again on the same day: nothing', first([] as never, "Today's date is 2026-12-29.") === '[]')
check('opened again on a later day: the new date', first([] as never, "Today's date is 2026-12-28.") === today)
check('told before: not again', first(said('2026-12-29'), "Today's date is 2026-12-28.") === '[]')
check('told an earlier one: the new date', first(said('2026-12-28'), "Today's date is 2026-12-27.") === today)

rmSync(configDir, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)

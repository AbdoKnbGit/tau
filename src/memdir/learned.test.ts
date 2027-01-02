/**
 * `/learn` without its window: the list of what holds in all projects, and what
 * Write and Edit do with it.
 *
 * Run: bun test src/memdir/learned.test.ts
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { setIsInteractive } from '../bootstrap/state.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../Tool.js'
import { clearMemoryFileCaches, getClaudeMds, getMemoryFiles } from '../utils/claudemd.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'
import { resetSettingsCache } from '../utils/settings/settingsCache.js'
import {
  getLearnedPath,
  isLearnedFile,
  isLearning,
  learnedForOpening,
  learnMode,
  type LearnedPlan,
  linesLike,
  MAX_LEARNED_BYTES,
  planLearned,
  readLearned,
  saveLearned,
  undoLearned,
  withoutLearning,
} from './learned.js'
import { callLearned, isAboutTheUser, keepFromList, learnedPermission, validateLearned, validateLearnedInShell } from './learnedCalls.js'
import { getAutoMemPath } from './paths.js'
import { isMemoryReminderDue, MEMORY_REMINDER, memoryReminder } from './memoryReminder.js'

const variables = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OVERRIDE_DATE', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY']
const before = variables.map(name => process.env[name])
const TODAY = '2027-01-02'
const OLD = '- Use tabs. (2026-01-01)\n- Answer in English. (2026-02-02)\n'
let home: string

function settings(values: object): void {
  writeFileSync(join(home, 'settings.json'), JSON.stringify(values))
  resetSettingsCache()
  clearMemoryFileCaches()
}
function list(text: string | Buffer): void {
  mkdirSync(join(home, 'rules'), { recursive: true })
  writeFileSync(getLearnedPath(), text)
}
const file = (): string => (existsSync(getLearnedPath()) ? readFileSync(getLearnedPath(), 'utf8') : '')
const add = (content: string) => planLearned({ content })
const edit = (old_string: string, new_string: string, replace_all = false) =>
  planLearned({ old_string, new_string, replace_all })
/** What the file says after the change, or why there is none. */
function make(plan: ReturnType<typeof planLearned>): string {
  if ('problem' in plan) return plan.problem
  saveLearned(plan)
  return file()
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tau-learn-'))
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.CLAUDE_CODE_OVERRIDE_DATE = TODAY
  delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  setIsInteractive(true)
  settings({ learnAcrossProjects: 'on' })
})
afterEach(() => {
  variables.forEach((name, i) => {
    if (before[i] === undefined) delete process.env[name]
    else process.env[name] = before[i]
  })
  setIsInteractive(false)
  resetSettingsCache()
  clearMemoryFileCaches()
  rmSync(home, { recursive: true, force: true })
})

describe('the switch', () => {
  test('is off as long as nobody chose, and on or ask by the user', () => {
    settings({})
    expect([learnMode(), isLearning(), isLearnedFile(getLearnedPath())]).toEqual([undefined, false, false])
    for (const mode of ['off', 'ask', 'on'] as const) {
      settings({ learnAcrossProjects: mode })
      expect([learnMode(), isLearning()]).toEqual([mode, mode !== 'off'])
      expect(isLearnedFile(getLearnedPath())).toBe(true)
    }
  })

  test('takes no wrong value, and the one of an earlier version as ask', () => {
    settings({ learnAcrossProjects: 'always', autoMemoryEnabled: true })
    expect([learnMode(), isLearning()]).toEqual([undefined, false])
    settings({ selfLearningEnabled: true })
    expect(learnMode()).toBe('ask')
    settings({ selfLearningEnabled: true, learnAcrossProjects: 'off' })
    expect(learnMode()).toBe('off')
  })

  test('needs the memories', () => {
    settings({ learnAcrossProjects: 'on', autoMemoryEnabled: false })
    expect([isLearning(), learnedForOpening()]).toEqual([false, undefined])
  })
})

describe('Write', () => {
  test('adds a line with its date, whatever it looks like', () => {
    for (const text of [
      'Answer in short sentences.',
      '- Answer in short sentences.\n',
      '* Answer in short sentences. (2020-01-01)',
      '1. Answer in short\n   sentences.',
      '# Learned\r\n\r\n- Answer in short sentences.\r\n',
      'What I learned:\n\n- Answer   in\tshort sentences.',
      `- ${TODAY}: Answer in short sentences. (${TODAY})`,
      `${TODAY} - Answer in short sentences.`,
      `(${TODAY}) Answer in short sentences.`,
      `- **${TODAY}:** Answer in short sentences.`,
    ]) {
      list(OLD)
      expect(make(add(text))).toBe(`${OLD}- Answer in short sentences. (${TODAY})\n`)
    }
    list('')
    expect(make(add(`Answer in short sentences (${TODAY}).`))).toBe(`- Answer in short sentences (${TODAY})\n`)
  })

  test('leaves a date that belongs to the sentence', () => {
    for (const text of ['2027-02-01: the old server goes.', `${TODAY} is the day of the move.`]) {
      list('')
      expect(make(add(text))).toBe(`- ${text} (${TODAY})\n`)
    }
  })

  test('makes the first line and the folder', () => {
    expect(make(add('Use tabs.'))).toBe(`- Use tabs. (${TODAY})\n`)
  })

  test('adds several lines, in any language', () => {
    expect(make(add('- Immer auf Deutsch antworten.\n- 总是用中文回答。'))).toBe(
      `- Immer auf Deutsch antworten. (${TODAY})\n- 总是用中文回答。 (${TODAY})\n`,
    )
  })

  test('takes only what is new when the model sends all that it has seen', () => {
    for (const before of ['', OLD]) {
      list(before)
      const { content } = learnedForOpening()!
      const all = before ? content.replace(before.trimEnd(), `${before}- Keep answers short.`) : content.replace('\n\nHow to', '\n\nKeep answers short.\n\nHow to')
      for (const sent of [all, all.replace(' Do it at once, together with your other tool calls.', ''), `${content}\n\n- Keep answers short.`]) {
        list(before)
        expect(make(add(sent))).toBe(`${before}- Keep answers short. (${TODAY})\n`)
      }
      expect(make(add(content))).toBe(before ? file() : 'There is no sentence in this.')
    }
  })

  test('never loses a line that the model does not know or leaves out', () => {
    list(OLD)
    expect(make(add('- Use tabs. (2026-01-01)\n- Keep answers short.'))).toBe(
      `${OLD}- Keep answers short. (${TODAY})\n`,
    )
  })

  test('saves nothing twice', () => {
    list(OLD)
    const plan = add('use  TABS') as LearnedPlan
    expect([plan.added, plan.known, plan.after === plan.before]).toEqual([[], ['- Use tabs. (2026-01-01)'], true])
    // Not the same, although only a sign differs.
    expect((add('- Write C#.\n- Write C++.') as LearnedPlan).added).toHaveLength(2)
  })

  test('refuses what is no sentence, a whole memory, too long or a secret', () => {
    const memory = '---\nname: short-answers\ntype: user\n---\n\nThe user wants short answers.\n\n**Why:** a small screen.\n'
    for (const [text, why] of [
      [memory, 'has a header'],
      [`\r\n${memory.replaceAll('\n', '\r\n')}`, 'has a header'],
      ['', 'no sentence'],
      ['# Title\n---\n', 'no sentence'],
      ['x'.repeat(301), 'too long'],
      [`The key is ghp_${'a1B2'.repeat(9)}`, 'contains a secret (GitHub PAT)'],
    ] as const) {
      expect(make(add(text))).toContain(why)
      expect(file()).toBe('')
    }
  })

  test('refuses when the list is full, and shows it', () => {
    const line = (i: number) => `- Sentence number ${i} ${'x'.repeat(200)} (2026-01-01)\n`
    list(Array.from({ length: 17 }, (_, i) => line(i)).join(''))
    const full = file()
    expect(Buffer.byteLength(full)).toBeLessThan(MAX_LEARNED_BYTES)
    const plan = add(`One more. ${'y'.repeat(250)}`)
    expect('problem' in plan && [plan.problem.includes('full'), plan.list]).toEqual([true, full])
    // One in the place of another still fits.
    expect(make(edit(line(3), 'Shorter.'))).toContain(`- Shorter. (${TODAY})\n`)
  })

  test('loads no file through a sentence', () => {
    expect(make(add('Use @scope/pkg and @~/.ssh/id_rsa, not `@other/pkg` or a@b.c'))).toBe(
      `- Use \`@scope/pkg\` and \`@~/.ssh/id_rsa\`, not \`@other/pkg\` or a@b.c (${TODAY})\n`,
    )
  })
})

describe('a line that may say the same', () => {
  test('is found in other words, and in any language', () => {
    for (const [line, said] of [
      ['Keep answers short.', 'Write short answers; the user does not read long ones.'],
      ['Use pnpm, never npm.', "Always use pnpm, never npm, in all of the user's projects."],
      ['Ask me before you delete a file.', 'Never delete a file in any project without asking the user first.'],
      ['Keine Emojis in Antworten.', 'In den Antworten will die Person keine Emojis.'],
      ['Toujours répondre en français.', "Il faut répondre en français à l'utilisateur."],
      ['总是用中文回答。', '请总是用中文回答我的问题。'],
      ['أجب دائما باللغة العربية', 'يجب أن تجيب دائما باللغة العربية'],
    ] as const) expect([line, linesLike([said], `# Rules\n\n- ${line}\n`).length]).toEqual([line, 1])
  })

  test('is none that speaks of something else, no heading and no single word', () => {
    const own = '# Use TypeScript in all projects\n\n- TypeScript\n- Go\n\n- Use pnpm, never npm.\n- Keep answers short.\n- Write code comments in English.\n'
    for (const said of ['Use TypeScript strict mode in new code.', 'Use metric units in all work, never inches.', 'The user is a nurse; explain things simply.', 'Dates are written like 31.12.2027.', 'Good names matter more than comments.']) {
      expect([said, linesLike([said], own)]).toEqual([said, []])
    }
  })
})

describe('Edit', () => {
  beforeEach(() => list(OLD))

  test('changes a line, and the others keep their date', () => {
    for (const [old, now] of [
      ['tabs', 'spaces'],
      ['- Use tabs. (2026-01-01)', '- Use spaces. (2026-01-01)'],
      ['- Use tabs. (2026-01-01)\n', 'Use spaces.\n'],
      ['- Use tabs. (2026-01-01)\r\n', 'Use spaces.'],
      // As it was in the conversation, without the date of today.
      ['- Use tabs. (2025-12-12)', 'Use spaces.'],
      ['Use tabs', 'Use spaces'],
      [`- ${TODAY}: Use tabs.`, `- ${TODAY}: Use spaces.`],
    ] as const) {
      list(OLD)
      expect(make(edit(old, now))).toBe(`- Use spaces. (${TODAY})\n- Answer in English. (2026-02-02)\n`)
    }
  })

  test('removes a line, and leaves none empty', () => {
    for (const old of ['- Use tabs. (2026-01-01)\n', '- Use tabs. (2026-01-01)', 'Use tabs.']) {
      list(OLD)
      expect(make(edit(old, '')).split('\n').filter(line => line.includes('tabs'))).toEqual([])
      expect(file()).toBe('- Answer in English. (2026-02-02)\n')
    }
    expect(make(edit('- Answer in English. (2026-02-02)', ''))).toBe('')
  })

  test('joins two lines into one', () => {
    expect(make(edit(OLD.trimEnd(), 'Use tabs and answer in English.'))).toBe(
      `- Use tabs and answer in English. (${TODAY})\n`,
    )
  })

  test('does not write a line that is there already', () => {
    expect(make(edit('Use tabs.', 'Answer in English'))).toBe('- Answer in English. (2026-02-02)\n')
  })

  test('says what is there when the text is missing or not clear', () => {
    const missing = edit('Use nothing', 'x')
    expect('problem' in missing && [missing.problem, missing.list]).toEqual(['The text to replace is not there.', OLD])
    const twice = edit('(2026-0', 'x')
    expect('problem' in twice && twice.problem).toContain('2 times')
  })

  test('adds a line where the old text is empty', () => {
    expect(make(edit('', 'Keep it short.'))).toBe(`${OLD}- Keep it short. (${TODAY})\n`)
  })

  test('leaves what the user wrote by hand as it is', () => {
    const own = `# My list\n\n- Use tabs. (2026-01-01)\n\nA line without a dash\n`
    list(own)
    expect(make(edit('Use tabs.', ''))).toBe('# My list\n\n\nA line without a dash\n')
    list(own)
    expect(make(add('Keep it short.'))).toBe(`${own}- Keep it short. (${TODAY})\n`)
  })
})

describe('the file', () => {
  test('keeps its line ends and its encoding', () => {
    list(OLD.replaceAll('\n', '\r\n'))
    expect(make(add('Keep it short.'))).toBe(`${OLD}- Keep it short. (${TODAY})\n`.replaceAll('\n', '\r\n'))
    const mark = String.fromCodePoint(0xfeff)
    list(Buffer.from(mark + OLD, 'utf16le'))
    expect(readLearned().lines).toEqual(OLD.trimEnd().split('\n'))
    saveLearned(add('Über alles kurz.') as LearnedPlan)
    expect(readLearned().lines).toEqual([...OLD.trimEnd().split('\n'), `- Über alles kurz. (${TODAY})`])
  })

  test('is used from its end when somebody made it too long, and can be shortened', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `- Line ${i} ${'x'.repeat(90)}`)
    list(`${lines.join('\n')}\n`)
    const { lines: used, left, bytes } = readLearned()
    expect([used.at(-1), used.length + left, bytes <= MAX_LEARNED_BYTES]).toEqual([lines[59], 60, true])
    expect(make(edit(lines[0]!, ''))).not.toContain('Line 0 ')
    expect(make(add('One more.'))).toContain('full')
  })
})

describe('undo', () => {
  test('takes back one change after the other', () => {
    list(OLD)
    make(add('Keep it short.'))
    make(edit('tabs', 'spaces'))
    make(edit('- Answer in English. (2026-02-02)\n', ''))
    for (const text of [
      `- Use spaces. (${TODAY})\n- Answer in English. (2026-02-02)\n- Keep it short. (${TODAY})\n`,
      `${OLD}- Keep it short. (${TODAY})\n`,
      OLD,
    ]) {
      expect(undoLearned()).toBeDefined()
      expect(file()).toBe(text)
    }
    expect(undoLearned()).toBeUndefined()
  })

  test('leaves what was written since', () => {
    make(add('Use tabs.'))
    list(`${file()}- By hand.\n`)
    expect(undoLearned()).toMatchObject({ added: [], removed: [`- Use tabs. (${TODAY})`] })
    expect(file()).toBe('- By hand.\n')
    make(add('Use tabs.'))
    list('- Use tabs, changed by hand.\n')
    expect(undoLearned()).toMatchObject({ added: [], removed: [] })
    expect(file()).toBe('- Use tabs, changed by hand.\n')
  })

  test('knows the last 20 changes, and no harm comes from a broken file of them', () => {
    for (let i = 0; i < 25; i++) make(add(`Sentence ${i} of many.`))
    let count = 0
    while (undoLearned()) count++
    expect([count, file().split('\n').length - 1]).toEqual([20, 5])
    writeFileSync(join(home, 'backups', 'learned.json'), '{"broken')
    expect(undoLearned()).toBeUndefined()
    expect(make(add('Still works.'))).toContain('Still works.')
  })
})

describe('what a conversation opens with', () => {
  const opening = async () => {
    clearMemoryFileCaches()
    return getClaudeMds((await getMemoryFiles()).filter(({ type }) => type === 'User'))
  }

  test('is the list, and in a window how to add to it', async () => {
    list(OLD)
    const inWindow = await opening()
    expect(inWindow).toContain(`Contents of ${getLearnedPath()} (user's private global instructions for all projects):`)
    expect(inWindow).toContain(OLD.trimEnd())
    expect(inWindow).toContain('call Write for this file with only the new line')
    expect(inWindow.split('Use tabs.')).toHaveLength(2)

    setIsInteractive(false)
    const inPrint = await opening()
    expect(inPrint).toContain(OLD.trimEnd())
    expect(inPrint).not.toContain('call Write')
    // The same as an agent of the window reads.
    expect(withoutLearning({ claudeMd: inWindow, currentDate: 'x' })).toEqual({ claudeMd: inPrint, currentDate: 'x' })
  })

  test('leaves to another file what the user wrote there for all projects', async () => {
    writeFileSync(join(home, 'CLAUDE.md'), 'Use tabs.\n')
    clearMemoryFileCaches()
    const opening = getClaudeMds(await getMemoryFiles())
    expect(opening).toContain('Use tabs.')
    expect(opening).toContain("If the user's private global instructions already say the same in other words, do not save it again")
  })

  test('is how to begin it in a window, and nothing in print mode', async () => {
    expect(await opening()).toContain('call Write for this file')
    setIsInteractive(false)
    expect(await opening()).toBe('')
  })

  test('does not change while ask and on take turns', async () => {
    list(OLD)
    const on = await opening()
    settings({ learnAcrossProjects: 'ask' })
    expect(await opening()).toBe(on)
  })

  test('has no list when it is off, and the file as any other rule before anybody chose', async () => {
    list(OLD)
    settings({ learnAcrossProjects: 'off' })
    expect(await opening()).toBe('')
    settings({})
    const rule = await opening()
    expect(rule).toContain(OLD.trimEnd())
    expect(rule).not.toContain('What holds in all')
  })

  test('is left out where the user excludes the file', async () => {
    list(OLD)
    settings({ learnAcrossProjects: 'on', claudeMdExcludes: ['**/rules/learned.md'] })
    expect(await opening()).toBe('')
  })

  test('has nothing to take out for an agent where nobody learns', () => {
    const context = { claudeMd: 'x', currentDate: 'y' }
    expect(withoutLearning(context)).toBe(context)
    expect(withoutLearning({ currentDate: 'y' })).toEqual({ currentDate: 'y' })
  })
})

describe('the calls of Write and Edit', () => {
  const context = (change: object = {}, permissions: object = {}) =>
    ({
      readFileState: createFileStateCacheWithSizeLimit(10),
      getAppState: () => ({ toolPermissionContext: { ...getEmptyToolPermissionContext(), ...permissions } }),
      ...change,
    }) as unknown as ToolUseContext
  const input = (content = 'Use tabs.') => ({ file_path: getLearnedPath(), content })

  test('leave every other file alone', async () => {
    const other = { file_path: join(home, 'rules', 'other.md'), content: 'x' }
    expect([
      validateLearned(other, context()),
      await learnedPermission(other, context()),
      await callLearned(other, context()),
    ]).toEqual([undefined, undefined, undefined])
    settings({})
    expect(validateLearned(input(), context())).toBeUndefined()
  })

  test('save by themselves or after a question', async () => {
    expect(await learnedPermission(input(), context())).toMatchObject({ behavior: 'allow' })
    settings({ learnAcrossProjects: 'ask' })
    expect(await learnedPermission(input(), context())).toMatchObject({
      behavior: 'ask',
      decisionReason: { type: 'safetyCheck', classifierApprovable: false, evenInBypass: true },
    })
    // Nothing would change, so there is nothing to ask.
    list(OLD)
    expect(await learnedPermission(input(), context())).toMatchObject({ behavior: 'allow' })
  })

  test('go the way of any other file without a window, or against a rule of the user', async () => {
    const rules = { alwaysDenyRules: { userSettings: [`Edit(//**/rules/**)`] } }
    setIsInteractive(false)
    expect(await learnedPermission(input(), context())).toBeUndefined()
    setIsInteractive(true)
    expect(await learnedPermission(input(), context({}, rules))).toBeUndefined()
  })

  test('of a new memory about the user are sent to the list, once', () => {
    getAutoMemPath.cache.clear!()
    const note = (type: string, name = `${type}.md`) => ({ file_path: join(getAutoMemPath(), name), content: `---\nname: x\ndescription: y\n${type}\n---\n\nA nurse.\n` })
    const turn = (chainId: string, change = {}) => context({ queryTracking: { chainId, depth: 0 }, ...change })
    const person = note('type: user', 'role.md')
    const { result, message } = validateLearned(person, turn('a')) as { result: boolean; message: string }
    expect([result, isAboutTheUser(message)]).toEqual([false, true])
    expect(message).toContain(`Write it to ${getLearnedPath()}, one short sentence`)
    // Sent once more, it holds only in this project.
    expect(validateLearned(person, turn('a'))).toBeUndefined()
    expect(validateLearned(note('metadata:\n  type: user', 'role.md'), turn('b'))).toMatchObject({ result: false })
    // The user was asked, and does not want it in the list.
    keepFromList('asked')
    expect(validateLearned(person, turn('asked'))).toBeUndefined()
    // Every other memory, an agent, a script, and everybody who did not switch it on.
    for (const type of ['type: feedback', 'type: project', 'type: reference', 'x: y']) expect(validateLearned(note(type, 'other.md'), turn('c'))).toBeUndefined()
    expect(validateLearned({ ...person, file_path: join(home, 'role.md') }, turn('c'))).toBeUndefined()
    expect(validateLearned(person, turn('c', { agentId: 'a1' }))).toBeUndefined()
    setIsInteractive(false)
    expect(validateLearned(person, turn('c'))).toBeUndefined()
    setIsInteractive(true)
    settings({ learnAcrossProjects: 'off' })
    expect(validateLearned(person, turn('c'))).toBeUndefined()
    // One that is there already stays a memory.
    settings({ learnAcrossProjects: 'on' })
    mkdirSync(getAutoMemPath(), { recursive: true })
    writeFileSync(person.file_path, person.content)
    expect(validateLearned(person, turn('c'))).toBeUndefined()
    getAutoMemPath.cache.clear!()
  })

  test('are refused for an agent, and when it is off', () => {
    expect(validateLearned(input(), context({ agentId: 'a1' }))).toMatchObject({ result: false })
    settings({ learnAcrossProjects: 'off' })
    expect(validateLearned(input(), context())).toMatchObject({ result: false })
    expect(file()).toBe('')
  })

  test('take the place of a shell that writes the file', () => {
    const path = getLearnedPath(), slashes = path.replaceAll('\\', '/'), belowHome = relative(homedir(), path).replaceAll('\\', '/')
    const isRefused = (command: string) => [command, validateLearnedInShell(command)?.result === false]
    for (const command of [
      `printf '\\n- Use tabs.\\n' >> '${slashes}'`,
      `echo "- Use tabs." >"${slashes}"`,
      `cat >> ${slashes} <<'EOF'\n- Use tabs.\nEOF`,
      `cat '${slashes}' && echo x | tee -a "${path}" | cat`,
      `sed -i 's/tabs/spaces/' ${slashes}`,
      `Add-Content -Path "${path}" -Value '- Use tabs.'`,
      `'- Use tabs.' | Out-File -Append -Encoding utf8 ${path}`,
      ...(belowHome.startsWith('..') || isAbsolute(belowHome) ? [] : ['~', '$HOME', '${HOME}', '$env:USERPROFILE'].map(home => `echo x >> "${home}/${belowHome}"`)),
      ...(process.platform === 'win32' ? [`echo x >> '/${slashes.replace(':', '')}'`] : []),
    ]) expect(isRefused(command)).toEqual([command, true])
    for (const command of [
      `cat '${slashes}'`,
      `cat '${slashes}' > copy.md`,
      `grep tabs ${slashes} | tee found.txt`,
      `rm '${slashes}'`,
      'echo "- Use tabs." >> .claude/rules/learned.md',
    ]) expect(isRefused(command)).toEqual([command, false])
    settings({ learnAcrossProjects: 'off' })
    expect(validateLearnedInShell(`echo x >> '${slashes}'`)).toBeUndefined()
  })

  test('tell the model what is there now', async () => {
    list(OLD)
    expect(validateLearned({ file_path: getLearnedPath(), old_string: 'nothing', new_string: '' }, context())).toEqual({
      result: false,
      errorCode: 0,
      message: `The text to replace is not there. For this file Write only adds lines, and Edit changes or removes them.\n\nIt says now:\n${OLD.trimEnd()}`,
    })
    expect(await callLearned(input('- Use tabs.\n- Keep it short.'), context())).toEqual({
      added: ['Keep it short.'],
      removed: [],
      message: `Saved for all projects:\n- Keep it short. (${TODAY})\n\nAlready there, so not saved again:\n- Use tabs. (2026-01-01)`,
    })
  })

  test('first ask about a line that may say the same, each line once', async () => {
    writeFileSync(join(home, 'CLAUDE.md'), '# Mine\n\n- Use pnpm, never npm.\n- Keep answers short.\n')
    mkdirSync(join(home, 'rules'))
    writeFileSync(join(home, 'rules', 'words.md'), 'Write code comments in English.\n')
    settings({ learnAcrossProjects: 'ask' })
    const pnpm = input('Always use pnpm, never npm, in all projects.'), english = input('Code comments must always be in English.')
    // Nothing is saved yet, so the user is not asked.
    expect(await learnedPermission(pnpm, context())).toMatchObject({ behavior: 'allow' })
    const asked = await callLearned(pnpm, context())
    expect(asked).toMatchObject({ added: [], removed: [], similar: [expect.stringContaining('CLAUDE.md: Use pnpm, never npm.')] })
    expect(asked!.message).toContain(`- Use pnpm, never npm. (${join(home, 'CLAUDE.md')})`)
    expect(asked!.message).not.toContain('Keep answers short.')
    expect((await callLearned(english, context()))!.similar).toEqual([expect.stringContaining('words.md: Write code comments in English.')])
    expect(file()).toBe('')
    // Sent once more, it is something else for the model. Now the user is asked.
    expect(await learnedPermission(pnpm, context())).toMatchObject({ behavior: 'ask' })
    expect(await callLearned(pnpm, context())).toMatchObject({ added: ['Always use pnpm, never npm, in all projects.'] })
    // What is like nothing there is saved at once, and so is a change of a line.
    expect(await callLearned(input('Use metric units, never inches.'), context())).toMatchObject({ added: ['Use metric units, never inches.'] })
    const change = { file_path: getLearnedPath(), old_string: 'Use metric units, never inches.', new_string: 'Keep all answers short.' }
    expect(await callLearned(change, context())).toMatchObject({ added: ['Keep all answers short.'], removed: ['Use metric units, never inches.'] })
    // After the next message of the user the line is a reason again.
    const next = context({ queryTracking: { chainId: 'next', depth: 0 } })
    expect((await callLearned(input('Use pnpm and never npm.'), next))!.added).toEqual([])
    expect((await callLearned(input('Use pnpm and never npm.'), next))!.added).toEqual(['Use pnpm and never npm.'])
  })

  test('ask about the lines of the list itself too, and leave them as they are', async () => {
    const own = `${OLD}- In Python, always use four spaces for indentation. (2026-03-03)\n`
    list(own)
    const script = input('In JavaScript, always use two spaces for indentation.')
    const asked = await callLearned(script, context({ queryTracking: { chainId: 'list', depth: 0 } }))
    expect(asked!.similar).toEqual([expect.stringContaining('learned.md: In Python, always use four spaces for indentation.')])
    expect(file()).toBe(own)
    await callLearned(script, context({ queryTracking: { chainId: 'list', depth: 1 } }))
    expect(file()).toBe(`${own}- In JavaScript, always use two spaces for indentation. (${TODAY})\n`)
  })

  test('are not news for the conversation that made them', async () => {
    list(OLD)
    const own = context()
    own.readFileState.set(getLearnedPath(), { content: OLD, timestamp: 0, offset: undefined, limit: undefined })
    await callLearned(input('Keep it short.'), own)
    expect(own.readFileState.get(getLearnedPath())?.content).toBe(file())
  })
})

describe('the reminder to save a memory', () => {
  const call = (path?: string) =>
    ({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: path ? 'Write' : 'Bash', input: { file_path: path } }] },
    }) as never

  test('names the list only while it is in use', () => {
    expect(memoryReminder()).toContain('learned.md')
    settings({ learnAcrossProjects: 'off' })
    expect(memoryReminder()).toBe(MEMORY_REMINDER)
    settings({})
    expect(memoryReminder()).toBe(MEMORY_REMINDER)
  })

  test('starts again after a line for all projects', () => {
    const calls = Array.from({ length: 30 }, () => call())
    expect(isMemoryReminderDue([...calls, call(getLearnedPath()), ...calls.slice(20)], true)).toBe(false)
    expect(isMemoryReminderDue([...calls, call('other.md')], true)).toBe(true)
  })
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import React from 'react'
import { KEYS, loadBuiltRuntime, mount } from './helpers/ink-built-runtime.mjs'

// /rewind must restore a file also when only its text tells that it changed, and its confirm screen must
// show every word at every width. Run `npm run build` first; TAU_TEST_BUNDLE points at another build.
const folder = mkdtempSync(join(realpathSync(tmpdir()), 'tau-rewind-'))
process.env.CLAUDE_CONFIG_DIR = join(folder, 'config')
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
process.env.DISABLE_TELEMETRY = '1'
process.env.DISABLE_ERROR_REPORTING = '1'
delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
const tau = await loadBuiltRuntime({
  paths: ['src/utils/fileHistory.ts', 'src/components/MessageSelector.tsx'],
  exports: ['setIsInteractive', 'MessageSelector', 'createUserMessage', 'fileHistoryTrackEdit',
    'fileHistoryMakeSnapshot', 'fileHistoryRewind', 'fileHistoryHasAnyChanges', 'checkOriginFileChanged'],
})
tau.setIsInteractive(true)
after(() => rmSync(folder, { recursive: true, force: true }))

/** A conversation's file history, driven as the program drives it: a snapshot at every prompt, a backup before every edit. */
async function conversation() {
  let state = { snapshots: [], trackedFiles: new Set(), snapshotSequence: 0 }
  const update = updater => { state = updater(state) }
  let current
  const self = {
    get state() { return state },
    async prompt(id = randomUUID()) {
      await tau.fileHistoryMakeSnapshot(update, id)
      return current = id
    },
    async edit(file, text) {
      await tau.fileHistoryTrackEdit(update, file, current)
      writeFileSync(file, text)
    },
    rewind: id => tau.fileHistoryRewind(update, id),
    hasChanges: id => tau.fileHistoryHasAnyChanges(state, id),
  }
  return self
}

const HOUR = 3_600_000
const ago = ms => new Date(Date.now() - ms)
const read = file => readFileSync(file, 'utf8')
function inFolder(name) {
  mkdirSync(join(folder, name), { recursive: true })
  return file => join(folder, name, file)
}

test('going back and forward restores edits that kept the length of the file', async () => {
  const at = inFolder('steps'), file = at('hill.js'), chat = await conversation()
  writeFileSync(file, 'size = 1\n')
  utimesSync(file, ago(HOUR), ago(HOUR))
  const points = []
  for (const size of [2, 3, 4]) {
    points.push([await chat.prompt(), `size = ${size - 1}\n`])
    await chat.edit(file, `size = ${size}\n`)
  }
  points.push([await chat.prompt(), 'size = 4\n'])
  for (const step of [0, 3, 1, 2, 0, 2, 1, 3, 0, 1, 3]) {
    const [id, text] = points[step]
    assert.equal(await chat.hasChanges(id), read(file) !== text, `before going to ${step}`)
    await chat.rewind(id)
    assert.equal(read(file), text, `prompt ${step}`)
    assert.equal(await chat.hasChanges(id), false, `after going to ${step}`)
  }
})

test('a prompt after going back keeps what is on the disk then', async () => {
  const at = inFolder('branch'), file = at('a.txt'), chat = await conversation()
  writeFileSync(file, 'one')
  const first = await chat.prompt()
  await chat.edit(file, 'two')
  const second = await chat.prompt()
  await chat.rewind(first)
  const third = await chat.prompt()
  await chat.rewind(second)
  assert.equal(read(file), 'two')
  await chat.rewind(third)
  assert.equal(read(file), 'one', 'the third prompt was sent with the first text on the disk')
})

test('a restored file has a fresh date, as build tools need it', async () => {
  const at = inFolder('date'), file = at('a.txt'), chat = await conversation()
  writeFileSync(file, 'one')
  utimesSync(file, ago(HOUR), ago(HOUR))
  const first = await chat.prompt()
  await chat.edit(file, 'two')
  const before = Date.now()
  await chat.rewind(first)
  assert.equal(read(file), 'one')
  assert.ok(statSync(file).mtimeMs >= before - 2_000, `${statSync(file).mtimeMs} is before ${before}`)
})

test('dates from the past or the future do not hide a change', async () => {
  const at = inFolder('dates'), old = at('old.txt'), early = at('early.txt'), chat = await conversation()
  writeFileSync(old, 'one')
  writeFileSync(early, 'one')
  utimesSync(early, ago(-HOUR), ago(-HOUR))
  const first = await chat.prompt()
  await chat.edit(old, 'two')
  await chat.edit(early, 'two')
  // Another program puts a file with an old date in its place.
  const second = await chat.prompt()
  writeFileSync(old, 'six')
  utimesSync(old, ago(5 * HOUR), ago(5 * HOUR))
  const third = await chat.prompt()
  for (const [id, text] of [[first, ['one', 'one']], [third, ['six', 'two']], [second, ['two', 'two']], [third, ['six', 'two']]]) {
    await chat.rewind(id)
    assert.deepEqual([read(old), read(early)], text)
  }
})

test('files made, removed and made again come and go', async () => {
  const at = inFolder('made'), file = at('new.txt'), chat = await conversation()
  const first = await chat.prompt()
  await chat.edit(file, 'one')
  const second = await chat.prompt()
  unlinkSync(file)
  const third = await chat.prompt()
  await chat.edit(file, 'two')
  const fourth = await chat.prompt()
  const now = () => { try { return read(file) } catch { return null } }
  for (const [id, text] of [[second, 'one'], [first, null], [fourth, 'two'], [third, null], [second, 'one'], [fourth, 'two']]) {
    await chat.rewind(id)
    assert.equal(now(), text)
  }
})

test('a file untouched since its backup is still not read', async () => {
  const at = inFolder('untouched'), file = at('a.txt'), chat = await conversation()
  writeFileSync(file, 'one')
  await chat.prompt()
  await chat.edit(file, 'two')
  const [{ backupFileName }] = Object.values(chat.state.snapshots.at(-1).trackedFileBackups)
  const stats = statSync(file)
  const dated = ms => Object.assign(Object.create(stats), { mode: stats.mode, size: stats.size, mtimeMs: stats.mtimeMs - ms, ctimeMs: stats.ctimeMs - ms })
  assert.equal(await tau.checkOriginFileChanged(file, backupFileName, dated(HOUR)), false, 'dates long before the backup settle it')
  assert.equal(await tau.checkOriginFileChanged(file, backupFileName, dated(0)), true, 'the text settles it otherwise')
})

test('the confirm screen shows every word at every width', async () => {
  const at = inFolder('screen'), message = tau.createUserMessage({ content: 'Now make ten.' })
  const h = React.createElement
  const nothing = () => {}
  // The names move the place where the longest line wraps.
  for (const names of [['hill.js'], ['hills-and-valleys.js'], ['a.js', 'b.js'], ['a.js', 'b.js', 'c.js']]) {
    const chat = await conversation()
    for (const name of names) writeFileSync(at(name), 'one\n')
    await chat.prompt(message.uuid)
    for (const name of names) await chat.edit(at(name), 'two\n')
    let complete
    for (let columns = 90; columns >= 30; columns--) {
      const screen = await mount(tau, h(tau.MessageSelector, {
        messages: [message], onClose: nothing, onPreRestore: nothing, onRestoreMessage: nothing, onRestoreCode: nothing, onSummarize: nothing,
      }), { columns, rows: 40 })
      try {
        screen.store.setState(state => ({ ...state, fileHistory: chat.state }))
        await screen.waitFor(/\(current\)/)
        await screen.press(KEYS.up)
        await screen.press(KEYS.enter)
        await screen.waitFor(/Never\s+mind/)
        // Without the pointer (a plain > in simple terminals), which every list draws a line lower when a
        // label is too long for it.
        const words = screen.frame().replace(/\(\d+\w? ?\w* ago\)|\(now\)|\(just now\)/, '(ago)').replace(/[\s│─❯>]/g, '')
        complete ??= words
        assert.equal(words, complete, `${columns} columns\n${screen.frame()}`)
      } finally { screen.close() }
    }
    for (const part of ['Now make ten.', 'The conversation will be forked.', 'The code will be restored', 'manually or via bash.']) {
      assert.ok(complete.includes(part.replaceAll(' ', '')), `${part}\n${complete}`)
    }
  }
})

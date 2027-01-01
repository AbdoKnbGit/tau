// Notes saved with the real Write and Edit of the built program: the line in MEMORY.md, and what
// the model is told. To compare the results with those of another build as well:
// TAU_MCP_TEST_BUNDLE=<new>/tau.mjs TAU_MEMORY_BASELINE_BUNDLE=<old>/tau.mjs
// node --test test/memory-index-tool-results.test.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { toJSONSchema } from 'zod/v4'
import { fixtureContext, loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

const sandbox = mkdtempSync(join(tmpdir(), 'tau-memory-index-results-'))
process.env.CLAUDE_CONFIG_DIR = join(sandbox, 'config')
process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0'
process.env.DISABLE_TELEMETRY = '1'
process.env.DISABLE_ERROR_REPORTING = '1'
delete process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
delete process.env.USER_TYPE
delete process.env.CLAUDE_INTERNAL_FC_OVERRIDES

const loadOptions = {
  paths: ['src/tools/FileWriteTool/FileWriteTool.ts', 'src/tools/FileEditTool/FileEditTool.ts', 'src/memdir/paths.ts', 'src/utils/fileStateCache.ts'],
  exports: ['FileWriteTool', 'FileEditTool', 'getAutoMemPath', 'createFileStateCacheWithSizeLimit'],
}
const runtime = await loadMcpRuntime(loadOptions)
let baseline
if (process.env.TAU_MEMORY_BASELINE_BUNDLE) {
  const bundle = process.env.TAU_MCP_TEST_BUNDLE
  process.env.TAU_MCP_TEST_BUNDLE = process.env.TAU_MEMORY_BASELINE_BUNDLE
  try { baseline = await loadMcpRuntime(loadOptions) }
  finally {
    if (bundle === undefined) delete process.env.TAU_MCP_TEST_BUNDLE
    else process.env.TAU_MCP_TEST_BUNDLE = bundle
  }
}
test.after(() => {
  assert.equal(dirname(resolve(sandbox)), resolve(tmpdir()))
  assert.ok(sandbox.includes('tau-memory-index-results-'))
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 })
})

const { FileWriteTool, FileEditTool } = runtime
const memoryDir = runtime.getAutoMemPath()
assert.ok(memoryDir.startsWith(sandbox), memoryDir)
const added = 'Its line in MEMORY.md was added automatically.'
const updated = 'Its line in MEMORY.md was updated automatically.'
const note = (name, description, body = 'Use vitest, never jest.') => `---\nname: ${name}\ndescription: ${description}\ntype: feedback\n---\n${body}\n`
const list = (folder = memoryDir) => existsSync(join(folder, 'MEMORY.md')) ? readFileSync(join(folder, 'MEMORY.md'), 'utf8') : undefined

/** A conversation with these tools, as far as they need one. */
function conversation() {
  const context = fixtureContext([FileWriteTool, FileEditTool], {
    readFileState: runtime.createFileStateCacheWithSizeLimit(100),
    updateFileHistoryState: () => {},
  })
  const { toolPermissionContext, ...state } = context.getAppState()
  context.getAppState = () => ({ ...state, toolPermissionContext: { ...toolPermissionContext, additionalWorkingDirectories: new Map() } })
  return async (tool, input, permission = async () => ({ behavior: 'allow', updatedInput: input })) => {
    const block = { type: 'tool_use', id: randomUUID(), name: tool.name, input }
    const results = []
    for await (const { message } of runtime.runToolUse(block,
      { type: 'assistant', uuid: randomUUID(), message: { id: randomUUID(), content: [block] } }, permission, context)) {
      results.push(...(Array.isArray(message?.message?.content) ? message.message.content : []).filter(part => part.type === 'tool_result'))
    }
    assert.equal(results.length, 1)
    assert.equal(results[0].tool_use_id, block.id)
    return { text: String(results[0].content), failed: results[0].is_error === true }
  }
}

test('Write adds the line of a new note, and both tools renew it', async () => {
  const run = conversation()
  const file = join(memoryDir, 'tests.md')
  assert.equal(list(), undefined)
  const created = await run(FileWriteTool, { file_path: file, content: note('Tests', 'Vitest, never Jest') })
  assert.deepEqual(created, { failed: false, text: `File created successfully at: ${file}\n\n${added}` })
  assert.equal(list(), '- [Tests](tests.md) — Vitest, never Jest\n')

  const edited = await run(FileEditTool, { file_path: file, old_string: 'Vitest, never Jest', new_string: 'Vitest only' })
  assert.ok(edited.text.startsWith(`The file ${file} has been updated successfully.\n\n${updated}`), edited.text)
  assert.equal(list(), '- [Tests](tests.md) — Vitest only\n')

  const body = await run(FileEditTool, { file_path: file, old_string: 'never jest', new_string: 'never, ever jest' })
  assert.doesNotMatch(body.text, /MEMORY\.md/, 'nothing to say when the line stays')
  const rewritten = await run(FileWriteTool, { file_path: file, content: note('Test runner', 'Vitest only') })
  assert.equal(rewritten.text, `The file ${file} has been updated successfully.\n\n${updated}`)
  assert.equal(list(), '- [Test runner](tests.md) — Vitest only\n')
})

test('saving a note again that is not on the list adds its line, without claiming a write', async () => {
  const run = conversation()
  const input = { file_path: join(memoryDir, 'again.md'), content: note('Again', 'the same twice') }
  await run(FileWriteTool, input)
  for (const [tool, same] of [[FileWriteTool, input], [FileEditTool, { file_path: input.file_path, old_string: 'never jest', new_string: 'never jest' }]]) {
    writeFileSync(join(memoryDir, 'MEMORY.md'), '')
    const result = await run(tool, same)
    if (result.failed) continue // Edit may refuse two equal texts before it runs.
    assert.match(result.text, /do not retry|already/i)
    assert.ok(result.text.endsWith(added), result.text)
    assert.equal(list(), '- [Again](again.md) — the same twice\n')
  }
})

test('the sentence comes before a long snippet and leaves the other notes at the end', () => {
  const result = FileEditTool.mapToolResultToToolResultBlockParam({
    filePath: 'x.md', oldString: 'a', newString: 'b', structuredPatch: [], replaceAll: true, memoryNote: added,
    editedSnippet: 'x'.repeat(10_000), syntaxWarning: 'syntax note', importWarning: 'import note',
  }, 'id')
  assert.ok(result.content.indexOf(added) < result.content.indexOf('Edited region'))
  assert.ok(result.content.endsWith('syntax note\nimport note'))
})

test('helpers that save at the same time keep each other\'s lines', async () => {
  writeFileSync(join(memoryDir, 'MEMORY.md'), '')
  const names = Array.from({ length: 12 }, (_, i) => `together-${i}`)
  await Promise.all(names.map(name => conversation()(FileWriteTool, { file_path: join(memoryDir, `${name}.md`), content: note(name, 'saved at once') })))
  assert.deepEqual(list().trim().split('\n').sort(), names.map(name => `- [${name}](${name}.md) — saved at once`).sort())
})

test('a note of an agent goes to the list of that agent', async () => {
  const before = list()
  const folder = join(sandbox, 'config', 'agent-memory', 'reviewer')
  const { text } = await conversation()(FileWriteTool, { file_path: join(folder, 'style.md'), content: note('Style', 'tabs') })
  assert.ok(text.endsWith(added), text)
  assert.equal(list(folder), '- [Style](style.md) — tabs\n')
  assert.equal(list(), before)
})

test('failed and denied saves leave the list alone', async () => {
  const before = list()
  const run = conversation()
  const file = join(memoryDir, 'refused.md')
  const denied = await run(FileWriteTool, { file_path: file, content: note('Refused', 'x') }, async () => ({ behavior: 'deny', message: 'fixture denied' }))
  assert.equal(denied.failed, true)
  assert.doesNotMatch(denied.text, /MEMORY\.md/)
  const failed = await run(FileEditTool, { file_path: file, old_string: 'x', new_string: 'y' })
  assert.equal(failed.failed, true)
  assert.doesNotMatch(failed.text, /MEMORY\.md/)
  assert.equal(existsSync(file), false)
  assert.equal(list(), before)
})

test('the path that was allowed decides whether it is a note', async () => {
  const run = conversation()
  const memory = { file_path: join(memoryDir, 'moved.md'), content: note('Moved', 'into the memory') }
  const ordinary = { file_path: join(sandbox, 'moved.md'), content: memory.content }
  const into = await run(FileWriteTool, ordinary, async () => ({ behavior: 'allow', updatedInput: memory }))
  assert.ok(into.text.endsWith(added), into.text)
  const before = list()
  const away = await run(FileWriteTool, memory, async () => ({ behavior: 'allow', updatedInput: ordinary }))
  assert.equal(away.text, `File created successfully at: ${ordinary.file_path}`)
  assert.equal(list(), before)
})

test('the list itself and other files are written as ever', async () => {
  const run = conversation()
  const index = join(memoryDir, 'MEMORY.md')
  rmSync(index)
  assert.equal((await run(FileWriteTool, { file_path: index, content: '- by hand\n' })).text, `File created successfully at: ${index}`)
  assert.equal(list(), '- by hand\n')
  const readme = join(sandbox, 'README.md')
  assert.equal((await run(FileWriteTool, { file_path: readme, content: note('Readme', 'not a note') })).text, `File created successfully at: ${readme}`)
  assert.equal(list(), '- by hand\n')
})

test('a list that Tau would have to ask for is left alone', async () => {
  // A memory folder somewhere else has no permission of its own.
  const folder = join(sandbox, 'elsewhere')
  mkdirSync(folder)
  process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = folder
  runtime.getAutoMemPath.cache.clear()
  try {
    assert.equal(resolve(runtime.getAutoMemPath()), resolve(folder))
    const file = join(folder, 'asked.md')
    assert.equal((await conversation()(FileWriteTool, { file_path: file, content: note('Asked', 'only the note was allowed') })).text, `File created successfully at: ${file}`)
    assert.equal(list(folder), undefined)
  } finally {
    delete process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
    runtime.getAutoMemPath.cache.clear()
  }
})

test('compared with the other build, prompts, inputs and the results of other files are the same', { skip: !baseline }, async () => {
  for (const name of ['FileWriteTool', 'FileEditTool']) {
    const oldTool = baseline[name], newTool = runtime[name]
    assert.equal(await newTool.description(), await oldTool.description())
    assert.equal(await newTool.prompt(), await oldTool.prompt())
    assert.deepEqual(toJSONSchema(newTool.inputSchema), toJSONSchema(oldTool.inputSchema))
    for (const filePath of [join(sandbox, 'ordinary.md'), join(memoryDir, 'MEMORY.md')]) {
      for (const noOp of [false, true]) {
        const data = { filePath, type: 'update', content: 'x', originalFile: 'a\nb', structuredPatch: [], noOp, syntaxWarning: 'syntax note' }
        assert.deepEqual(newTool.mapToolResultToToolResultBlockParam(data, 'same-id'), oldTool.mapToolResultToToolResultBlockParam(data, 'same-id'))
      }
    }
  }
})

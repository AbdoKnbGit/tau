import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

// A subagent's conversation view, on the shipped AgentTool and task registry.
// Only the model-backed iterator is replaced, with one the test feeds.
const tempRoot = mkdtempSync(join(tmpdir(), 'tau-agent-view-'))
process.env.CLAUDE_CODE_TMPDIR = tempRoot
process.env.CLAUDE_CONFIG_DIR = tempRoot
delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
delete process.env.CLAUDE_AUTO_BACKGROUND_TASKS

const distPath = resolve('dist/tau.mjs')
let bundle = readFileSync(distPath, 'utf8').replace(/\nvoid main\d*\(\);\r?\n/, '\n')
const agentToolName = bundle.match(/(AgentTool\d*) = buildTool\(/)?.[1]
assert.ok(agentToolName, 'AgentTool must be present in the built runtime')
bundle += `
export function __agentView(makeStream) {
  init_AgentTool(); init_LocalAgentTask(); init_store(); init_sdkEventQueue();
  if (typeof init_agentViewHelpers === 'function') init_agentViewHelpers();
  if (typeof init_framework === 'function') init_framework();
  runAgent = makeStream;
  return { AgentTool: ${agentToolName}, LocalAgentTask, backgroundAgentTask, createStore,
    enterAgentView, exitAgentView, queuePendingMessage, registerAsyncAgent,
    restoreFinishedAgentTask, killAsyncAgent, AbortError, drainSdkEvents, clearCommandQueue };
}
`
const auditPath = join(dirname(distPath), `.agent-view-${process.pid}.mjs`)
writeFileSync(auditPath, bundle)
let loadRuntime
try {
  loadRuntime = (await import(pathToFileURL(auditPath).href)).__agentView
} finally {
  unlinkSync(auditPath)
}
test.after(() => rmSync(tempRoot, { recursive: true, force: true }))

const tick = () => new Promise(resolve => setImmediate(resolve))

function assistant(id, text) {
  return {
    type: 'assistant', uuid: id, timestamp: new Date().toISOString(),
    message: { id, role: 'assistant', model: 'test-model',
      content: [{ type: 'text', text }],
      usage: { input_tokens: 2, output_tokens: 1 } },
  }
}

// A run the test drives: push() yields a message, end() finishes it.
function fixture() {
  const queue = []
  let wake
  let ended = false
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  const runtime = loadRuntime(async function* (params) {
    started(params)
    const signal = params.override.abortController.signal
    while (true) {
      if (signal.aborted) throw new runtime.AbortError()
      if (queue.length) { yield queue.shift(); continue }
      if (ended) return
      await new Promise(resolve => { wake = resolve })
    }
  })
  runtime.drainSdkEvents()
  runtime.clearCommandQueue()
  const store = runtime.createStore({
    tasks: {},
    agentNameRegistry: new Map(),
    toolPermissionContext: {
      mode: 'default', additionalWorkingDirectories: new Map(),
      alwaysAllowRules: {}, alwaysDenyRules: {}, alwaysAskRules: {},
    },
    mcp: { clients: [], tools: [] },
    speculation: { status: 'idle' },
  })
  const context = {
    getAppState: store.getState,
    setAppState: store.setState,
    abortController: new AbortController(),
    toolUseId: 'agent-view-tool',
    messages: [],
    setResponseLength: () => {},
    setToolJSX: () => {},
    options: {
      tools: [], mcpClients: [], mainLoopModel: 'test-model',
      agentDefinitions: { activeAgents: [{
        agentType: 'view-test', source: 'projectSettings',
        getSystemPrompt: () => 'Test agent.',
      }] },
    },
  }
  const outcome = runtime.AgentTool.call({
    subagent_type: 'view-test', description: 'Look around', prompt: 'Read everything.',
  }, context, async () => ({ behavior: 'allow' }), {
    message: { id: 'agent-view-message' },
  }).then(value => ({ value }), error => ({ error }))
  return {
    runtime, store, outcome, started: startedPromise,
    task: () => Object.values(store.getState().tasks)[0],
    push: async message => { queue.push(message); wake?.(); await tick(); await tick() },
    end: () => { ended = true; wake?.() },
  }
}

test('a viewed foreground agent shows each message as it runs, and stays when it finishes', async () => {
  const f = fixture()
  await f.started
  const id = f.task().id
  f.runtime.enterAgentView(id, f.store.setState)
  await f.push(assistant('m1', 'first'))
  assert.deepEqual(f.task().messages.map(m => m.uuid), ['m1'])
  await f.push(assistant('m2', 'second'))
  assert.deepEqual(f.task().messages.map(m => m.uuid), ['m1', 'm2'])
  f.end()
  const { value, error } = await f.outcome
  assert.equal(error, undefined)
  assert.equal(value.data.status, 'completed')
  const kept = f.store.getState().tasks[id]
  assert.ok(kept, 'the viewed agent stays registered')
  assert.equal(kept.status, 'completed')
  assert.equal(kept.notified, true)
  assert.equal(kept.retain, true)
  assert.equal(kept.evictAfter, undefined)
  assert.ok(kept.endTime > 0)
  assert.equal(kept.abortController, undefined)
  assert.deepEqual(kept.messages.map(m => m.uuid), ['m1', 'm2'])
  f.runtime.exitAgentView(f.store.setState)
  const released = f.store.getState().tasks[id]
  assert.equal(released.retain, false)
  assert.equal(released.messages, undefined)
  assert.ok(released.evictAfter > Date.now())
})

test('an agent nobody views still leaves the registry when it finishes', async () => {
  const f = fixture()
  await f.started
  const id = f.task().id
  await f.push(assistant('m1', 'first'))
  assert.equal(f.task().messages, undefined, 'nothing is kept for a view nobody opened')
  f.end()
  assert.equal((await f.outcome).value.data.status, 'completed')
  assert.equal(f.store.getState().tasks[id], undefined)
})

test('after Ctrl+B the open view keeps following the same run, without repeats', async () => {
  const f = fixture()
  await f.started
  const id = f.task().id
  f.runtime.enterAgentView(id, f.store.setState)
  await f.push(assistant('m1', 'before'))
  assert.equal(f.runtime.backgroundAgentTask(id, f.store.getState, f.store.setState), true)
  assert.equal((await f.outcome).value.data.status, 'async_launched')
  await f.push(assistant('m2', 'after'))
  await f.push(assistant('m3', 'later'))
  assert.deepEqual(f.task().messages.map(m => m.uuid), ['m1', 'm2', 'm3'])
  f.end()
  for (let i = 0; i < 20 && f.task().status === 'running'; i++) await tick()
  assert.equal(f.task().status, 'completed')
  assert.deepEqual(f.task().messages.map(m => m.uuid), ['m1', 'm2', 'm3'])
})

test('a follow-up waiting on a foreground agent keeps it registered after it finishes', async () => {
  const f = fixture()
  await f.started
  const id = f.task().id
  f.runtime.queuePendingMessage(id, 'one more thing', f.store.setState)
  // Its final answer: no tool round follows, so the queue is never drained.
  await f.push(assistant('m1', 'final answer'))
  f.end()
  assert.equal((await f.outcome).value.data.status, 'completed')
  const kept = f.store.getState().tasks[id]
  assert.ok(kept)
  assert.equal(kept.status, 'completed')
  assert.equal(kept.notified, true)
  assert.deepEqual(kept.pendingMessages, ['one more thing'])
  assert.ok(kept.evictAfter > Date.now(), 'not viewed, so it is evicted later as usual')
})

test('a resume keeps the delegated prompt for display and moves prompt to the new message', async () => {
  const f = fixture()
  f.end()
  await f.outcome
  const setState = f.store.setState
  f.runtime.registerAsyncAgent({
    agentId: 'resumed-agent', description: 'Resumable', prompt: 'Original task.',
    selectedAgent: { agentType: 'view-test' }, setAppState: setState,
  })
  f.runtime.enterAgentView('resumed-agent', setState)
  f.runtime.killAsyncAgent('resumed-agent', setState)
  f.runtime.registerAsyncAgent({
    agentId: 'resumed-agent', description: 'Resumable', prompt: 'Follow-up.',
    selectedAgent: { agentType: 'view-test' }, setAppState: setState,
  })
  let task = f.store.getState().tasks['resumed-agent']
  assert.equal(task.prompt, 'Follow-up.', 'TaskOutput keeps reporting the latest prompt')
  assert.equal(task.delegationPrompt, 'Original task.')
  assert.equal(task.retain, true)
  f.runtime.killAsyncAgent('resumed-agent', setState)
  f.runtime.registerAsyncAgent({
    agentId: 'resumed-agent', description: 'Resumable', prompt: 'Second follow-up.',
    selectedAgent: { agentType: 'view-test' }, setAppState: setState,
  })
  task = f.store.getState().tasks['resumed-agent']
  assert.equal(task.delegationPrompt, 'Original task.')
  f.runtime.killAsyncAgent('resumed-agent', setState)
})

test('a finished agent is registered again once, terminal and notified, with no start event', async () => {
  const f = fixture()
  f.end()
  await f.outcome
  f.runtime.drainSdkEvents()
  const agent = {
    agentId: 'finished-agent', description: 'Done earlier', prompt: 'Do it.',
    agentType: 'Explore', status: 'killed', startTime: 1000, endTime: 2000,
  }
  f.runtime.restoreFinishedAgentTask(agent, f.store.setState)
  const task = f.store.getState().tasks['finished-agent']
  assert.equal(task.type, 'local_agent')
  assert.equal(task.status, 'killed')
  assert.equal(task.notified, true)
  assert.equal(task.agentType, 'Explore')
  assert.equal(task.startTime, 1000)
  assert.equal(task.endTime, 2000)
  assert.deepEqual(task.pendingMessages, [])
  assert.ok(task.evictAfter > Date.now())
  assert.equal(f.runtime.drainSdkEvents().filter(e => e.subtype === 'task_started').length, 0)
  f.runtime.restoreFinishedAgentTask({ ...agent, status: 'completed' }, f.store.setState)
  assert.equal(f.store.getState().tasks['finished-agent'], task, 'a second restore is a no-op')
})

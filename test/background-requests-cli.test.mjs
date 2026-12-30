// Run after `node build.mjs`. What Tau sends unasked. Its usage events and metrics, the feature switches, the
// fast mode status and the MCP registry are Anthropic's, so they are for a session on Anthropic alone, whatever
// Anthropic keys are around. A proxy writes down each host Tau wants to reach and lets nothing out.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openLab, pause, terminalTests, waitFor, write } from './helpers/cli-lab.mjs'
import { anthropicReply } from './mcp-instructions/anthropic-reply.mjs'

const ANTHROPIC = /(^|\.)(anthropic|claude)\.(com|ai)$/

/** A lab whose way out is the recorder, with both providers answered here. `refuse` names one that turns requests down. */
async function openOnline(name, provider, { savedKeys = {}, state = {}, env = {} } = {}) {
  const net = { hosts: [], answered: [], refuse: undefined, anthropicHosts: () => net.hosts.filter(host => ANTHROPIC.test(host)) }
  const home = mkdtempSync(join(tmpdir(), 'tau background home '))
  const server = createServer(async (request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    for await (const part of request) raw += part
    const [, standIn] = request.url.split('/')
    if (request.url.startsWith('http')) net.hosts.push(new URL(request.url).hostname)
    if (net.refuse === standIn) {
      response.writeHead(standIn === 'anthropic' ? 401 : 402, { 'content-type': 'application/json', 'x-should-retry': 'false' })
      return response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'the stand-in refused this account' } }))
    }
    if (request.method !== 'POST' || !/\/(messages|completions)\b/.test(request.url)) {
      response.writeHead(request.url.startsWith('http') ? 502 : 200, { 'content-type': 'application/json' })
      return response.end('{"data":[],"input_tokens":1}')
    }
    const { model, tools } = JSON.parse(raw)
    if (tools?.length) net.answered.push(standIn)
    const answer = `ANSWER-${net.answered.length}`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(standIn === 'anthropic' ? anthropicReply(answer, model)
      : `data: ${JSON.stringify({ id: 'answer', model, choices: [{ index: 0, delta: { content: answer }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  server.on('connect', (request, socket) => {
    net.hosts.push(request.url.replace(/:\d+$/, ''))
    socket.on('error', () => {})
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const address = `http://127.0.0.1:${server.address().port}`
  write(join(home, '.config', 'claude-code', 'provider-keys.json'), { version: 1, keys: { deepseek: 'background-fixture-key', ...savedKeys }, metadata: {} })
  const lab = await openLab(name, {
    state: { activeProvider: provider, ...state },
    env: {
      HOME: home, USERPROFILE: home, HTTPS_PROXY: address, HTTP_PROXY: address,
      ANTHROPIC_BASE_URL: `${address}/anthropic`, DEEPSEEK_BASE_URL: `${address}/deepseek`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '', DISABLE_TELEMETRY: '', DISABLE_ERROR_REPORTING: '',
      ...env,
    },
  })
  return {
    net, lab,
    async close() {
      await lab.close()
      server.closeAllConnections()
      server.close()
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
    },
  }
}

if (!process.argv.includes('--terminal-case')) {
  const cases = [
    ['with DeepSeek chosen and no Anthropic key', 'deepseek', { env: { ANTHROPIC_API_KEY: '' } }],
    ['with DeepSeek chosen, an Anthropic key saved and another in the variable', 'deepseek', { savedKeys: { firstParty: 'sk-ant-saved-fixture-key' } }],
    ['with Anthropic chosen', 'firstParty', {}],
  ]
  for (const [title, provider, options] of cases)
    test(`print mode ${title}`, { timeout: 120_000 }, async () => {
      const { net, lab, close } = await openOnline('background', provider, options)
      try {
        const { code, stdout, stderr } = await lab.print('hello', provider === 'deepseek' ? ['--model', 'deepseek-chat'] : [])
        assert.equal(code, 0, `${stdout.slice(-400)}\n${stderr.slice(-800)}`)
        assert.match(stdout, /ANSWER-1/)
        assert.deepEqual(net.answered, [provider === 'deepseek' ? 'deepseek' : 'anthropic'])
        if (provider === 'deepseek') assert.deepEqual(net.anthropicHosts(), [])
        else assert.ok(net.anthropicHosts().includes('api.anthropic.com'), `only ${net.hosts}`)
      } finally {
        await close()
      }
    })
}

await terminalTests(import.meta.url, {
  // The fallback chain moves the session, as picking a model does.
  'a session that moves to Anthropic and away again': async pty => {
    const { net, lab, close } = await openOnline('background move', 'deepseek', {
      state: {
        fallbackEnabled: true,
        fallbackTargets: [{ provider: 'firstParty', model: 'claude-sonnet-4-6' }, { provider: 'deepseek', model: 'deepseek-chat' }],
      },
    })
    try {
      // The status line has spaces around the slash where a short path leaves room for them.
      const window = await lab.terminal(pty, { args: ['--model', 'deepseek-chat'], isReady: screen => /DeepSeek ?\/ ?deepseek-chat/.test(screen) })
      const ask = async (text, provider) => {
        const next = net.answered.length + 1
        await window.submit(text)
        await window.shows(new RegExp(`ANSWER-${next}\\b`), 40_000)
        assert.equal(net.answered.at(-1), provider)
        await pause(500)
      }
      await ask('FIRST-QUESTION', 'deepseek')
      assert.deepEqual(net.anthropicHosts(), [])

      net.refuse = 'deepseek'
      await ask('SECOND-QUESTION', 'anthropic')
      await waitFor(() => net.anthropicHosts().includes('api.anthropic.com'), 'the calls of a session on Anthropic', 30_000, () => `${net.hosts}\n${window.details()}`)

      net.refuse = 'anthropic'
      await ask('THIRD-QUESTION', 'deepseek')
      await pause(1500)
      net.hosts.length = 0
      await ask('FOURTH-QUESTION', 'deepseek')
      // Leaving sends the usage events that wait for their turn.
      await window.exit()
      assert.deepEqual(net.anthropicHosts(), [])
    } finally {
      await close()
    }
  },
})

// `tau auth` through the built CLI. Tau signs in to Anthropic with an API key in its own key store.
// The config folder is shared with Claude Code, whose own sign-in in there has to survive all of it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

const cli = resolve('dist/cli.mjs')
const root = mkdtempSync(join(tmpdir(), 'tau key login é-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const planLogin = JSON.stringify({
  claudeAiOauth: { accessToken: 'fixture-plan-token', refreshToken: 'fixture-plan-refresh', expiresAt: Date.now() + 86_400_000, scopes: ['user:inference'], subscriptionType: 'max' },
  mcpOAuth: { 'server|1': { accessToken: 'fixture-mcp-token' } },
})
const claudeCode = { hasCompletedOnboarding: true, primaryApiKey: 'fixture-console-key', oauthAccount: { accountUuid: 'fixture-account', emailAddress: 'plan@example.com' } }

let caseNumber = 0

/** A machine where Claude Code is signed in with a plan, and Tau with these keys. */
function machine(keys) {
  const home = join(root, `case-${caseNumber++}`)
  const paths = {
    home,
    keys: join(home, '.config', 'claude-code', 'provider-keys.json'),
    credentials: join(home, 'config', '.credentials.json'),
    config: join(home, 'config', '.claude.json'),
  }
  mkdirSync(join(home, '.config', 'claude-code'), { recursive: true })
  mkdirSync(join(home, 'config'), { recursive: true })
  writeFileSync(paths.keys, JSON.stringify({ version: 1, keys, metadata: {} }))
  writeFileSync(paths.credentials, planLogin)
  writeFileSync(paths.config, JSON.stringify({ ...claudeCode, activeProvider: 'firstParty' }))
  return paths
}

function tau({ home }, args, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|GOOGLE_|TAU_|CI$|NODE_OPTIONS$)/i.test(key)))
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], {
    cwd: home, encoding: 'utf8', timeout: 60_000, windowsHide: true,
    env: {
      ...env,
      HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'config'), NODE_ENV: 'production',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', TAU_SKIP_PREFLIGHT: '1',
      ...extra,
    },
  })
  return { status, stdout, stderr }
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

test('the browser sign-in commands say how to sign in instead', { timeout: 120_000 }, () => {
  const place = machine({})
  // A build from before this change stops at this variable, where it would otherwise open a real sign-in page.
  const env = { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture-refresh-token' }
  for (const args of [['auth', 'login'], ['auth', 'login', '--console'], ['setup-token']]) {
    const { status, stdout, stderr } = tau(place, args, env)
    assert.equal(status, 1, args.join(' '))
    assert.match(stderr, /API key\. Run \/login in Tau, or set ANTHROPIC_API_KEY/)
    assert.equal(stdout, '')
  }
  assert.equal(readFileSync(place.credentials, 'utf8'), planLogin)
})

test('without a key, tau -p says how to sign in, whatever other programs left behind', { timeout: 120_000 }, () => {
  const place = machine({})
  // A profile of Anthropic's own ant tool that is signed out. Its missing file used to be the whole answer.
  const ant = join(place.home, 'ant')
  mkdirSync(join(ant, 'configs'), { recursive: true })
  writeFileSync(join(ant, 'configs', 'default.json'), JSON.stringify({ version: '1.0', authentication: { type: 'user_oauth' } }))
  const { status, stdout } = tau(place, ['-p', 'hello'], { ANTHROPIC_CONFIG_DIR: ant })
  assert.equal(status, 1)
  assert.match(stdout, /^Not logged in · Please run \/login\s*$/)
})

test('tau auth status counts a saved key, not a Claude plan login', { timeout: 120_000 }, () => {
  const withKey = tau(machine({ firstParty: 'sk-ant-saved-key' }), ['auth', 'status'])
  assert.equal(withKey.status, 0, withKey.stderr)
  assert.deepEqual(JSON.parse(withKey.stdout), { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: '/login managed key' })

  const planOnly = tau(machine({}), ['auth', 'status'], { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-plan-token' })
  assert.equal(planOnly.status, 1)
  assert.equal(JSON.parse(planOnly.stdout).loggedIn, false)
})

test('tau auth logout deletes the saved key and nothing of Claude Code or another provider', { timeout: 120_000 }, () => {
  const place = machine({ firstParty: 'sk-ant-saved-key', deepseek: 'sk-other-provider' })
  const { status, stdout, stderr } = tau(place, ['auth', 'logout'])
  assert.equal(status, 0, stderr)
  assert.match(stdout, /Successfully logged out from Anthropic/)
  assert.deepEqual(readJson(place.keys).keys, { deepseek: 'sk-other-provider' })
  assert.equal(readFileSync(place.credentials, 'utf8'), planLogin)
  const config = readJson(place.config)
  for (const [name, value] of Object.entries(claudeCode)) assert.deepEqual(config[name], value, name)
})

/**
 * Gemini quota classifier unit tests.
 *
 * Validates the Google-error-body parser + classifier against real-shape
 * response payloads captured from gemini-cli behavior docs and from
 * antigravity forums (scrubbed). The classifier is load-bearing for the
 * 403 stale-project re-onboard fix and for rotation.
 *
 * Run:  bun run src/lanes/gemini/quota.test.ts
 */

import {
  classifyGeminiError,
  parseGoogleErrorDetails,
  isReonboardCase,
  isRotationCase,
  isBackoffRetryCase,
  safeGoogleLink,
} from './quota.js'

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e: any) {
    failed++
    console.log(`  FAIL ${name}: ${e?.message ?? String(e)}`)
  }
}

function assert(cond: unknown, hint: string): void {
  if (!cond) throw new Error(hint)
}

function main(): void {
  console.log('quota classifier:')

  // ── 403 stale-project → auth-stale (the original bug) ────────────
  test('403 cloudaicompanion → auth-stale + reonboard case', () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        message: 'User does not have permission to access cloudaicompanion project.',
        status: 'PERMISSION_DENIED',
      },
    })
    const cls = classifyGeminiError(403, body)
    assert(cls.kind === 'auth-stale', `wanted auth-stale, got ${cls.kind}`)
    assert(isReonboardCase(cls), 'should be a reonboard case')
  })

  test('403 "project might not exist" → auth-stale', () => {
    const body = '{"error":{"code":403,"message":"The project might not exist."}}'
    const cls = classifyGeminiError(403, body)
    assert(cls.kind === 'auth-stale', `wanted auth-stale, got ${cls.kind}`)
  })

  // ── 403 with insufficient credits → terminal-quota ──────────────
  test('403 INSUFFICIENT_G1_CREDITS_BALANCE → terminal-quota', () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        message: 'Credits exhausted',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'INSUFFICIENT_G1_CREDITS_BALANCE',
            domain: 'cloudcode-pa.googleapis.com',
          },
        ],
      },
    })
    const cls = classifyGeminiError(403, body)
    assert(cls.kind === 'terminal-quota', `wanted terminal-quota, got ${cls.kind}`)
    assert(isRotationCase(cls), 'should be a rotation case')
    assert(cls.details.insufficientCredits === true, 'should mark insufficientCredits')
  })

  // ── 429 rate-limit → retryable-quota + rotation ─────────────────
  test('429 with RetryInfo → retryable-quota with retryAfterMs', () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        message: 'Rate limit exceeded',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '42s',
          },
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [
              { subject: 'project/foo', description: 'RPM exceeded' },
            ],
          },
        ],
      },
    })
    const cls = classifyGeminiError(429, body)
    assert(cls.kind === 'retryable-quota', `wanted retryable-quota, got ${cls.kind}`)
    assert(cls.retryAfterMs === 42_000, `retryAfterMs wrong: ${cls.retryAfterMs}`)
    assert(isRotationCase(cls), 'should be a rotation case')
    assert(cls.details.quotaFailures && cls.details.quotaFailures.length === 1, 'quotaFailures missing')
  })

  // ── 400 with token-limit body → prompt-too-long ─────────────────
  test('400 with "prompt is too long" body → prompt-too-long', () => {
    const body = '{"error":{"code":400,"message":"The prompt is too long. Try reducing context."}}'
    const cls = classifyGeminiError(400, body)
    assert(cls.kind === 'prompt-too-long', `wanted prompt-too-long, got ${cls.kind}`)
  })

  test('400 with "token limit" body → prompt-too-long', () => {
    const body = 'context exceeds the token limit of 1048576'
    const cls = classifyGeminiError(400, body)
    assert(cls.kind === 'prompt-too-long', `wanted prompt-too-long, got ${cls.kind}`)
  })

  test("400 in Google's own words → prompt-too-long", () => {
    for (const message of [
      'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
      'Unable to submit request because the input token count is 1200000 but model only supports up to 1048576. Reduce the input token count and try again.',
    ]) {
      const cls = classifyGeminiError(400, JSON.stringify({ error: { code: 400, message, status: 'INVALID_ARGUMENT' } }))
      assert(cls.kind === 'prompt-too-long', `wanted prompt-too-long, got ${cls.kind}`)
    }
  })

  // ── 400 generic → non-retryable ─────────────────────────────────
  test('400 malformed request → non-retryable', () => {
    const body = '{"error":{"code":400,"message":"Invalid request: missing field"}}'
    const cls = classifyGeminiError(400, body)
    assert(cls.kind === 'non-retryable', `wanted non-retryable, got ${cls.kind}`)
  })

  // ── 500/503 → transient ─────────────────────────────────────────
  test('500 → transient', () => {
    const cls = classifyGeminiError(500, '{"error":{"code":500,"message":"Internal"}}')
    assert(cls.kind === 'transient', `wanted transient, got ${cls.kind}`)
  })

  test('503 → transient', () => {
    const cls = classifyGeminiError(503, 'Service Unavailable')
    assert(cls.kind === 'transient', `wanted transient, got ${cls.kind}`)
  })

  // ── 503 "No capacity" UNAVAILABLE → retryable-quota (rotates accounts) ──
  test('503 "No capacity" UNAVAILABLE → retryable-quota', () => {
    const body = JSON.stringify({
      error: {
        code: 503,
        message: 'No capacity available for model gemini-3.1-pro-high on the server',
        status: 'UNAVAILABLE',
      },
    })
    const cls = classifyGeminiError(503, body)
    assert(cls.kind === 'retryable-quota', `wanted retryable-quota, got ${cls.kind}`)
    assert(isRotationCase(cls), 'should rotate accounts on retry')
  })

  test('503 RESOURCE_EXHAUSTED → retryable-quota', () => {
    const body = JSON.stringify({
      error: {
        code: 503,
        message: 'Quota exceeded',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'RESOURCE_EXHAUSTED',
        }],
      },
    })
    const cls = classifyGeminiError(503, body)
    assert(cls.kind === 'retryable-quota', `wanted retryable-quota, got ${cls.kind}`)
  })

  // ── Validation-required flow ────────────────────────────────────
  test('403 with Help.validationLink → validation-required', () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        message: 'Please validate your account',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.Help',
            links: [
              {
                description: 'Validate your account',
                url: 'https://antigravity.google.com/validate',
              },
            ],
          },
        ],
      },
    })
    const cls = classifyGeminiError(403, body)
    assert(cls.kind === 'validation-required', `wanted validation-required, got ${cls.kind}`)
    assert(cls.details.validationLink?.startsWith('https://'), 'validationLink missing')
  })

  // ── 401 → auth-stale ────────────────────────────────────────────
  test('401 → auth-stale', () => {
    const cls = classifyGeminiError(401, '{"error":{"code":401,"message":"Unauthorized"}}')
    assert(cls.kind === 'auth-stale', `wanted auth-stale, got ${cls.kind}`)
  })

  // ── Body parser robustness ──────────────────────────────────────
  test('parseGoogleErrorDetails empty body → {}', () => {
    const d = parseGoogleErrorDetails('')
    assert(Object.keys(d).length === 0, 'should be empty')
  })
  test('parseGoogleErrorDetails malformed JSON → {}', () => {
    const d = parseGoogleErrorDetails('not json at all')
    assert(Object.keys(d).length === 0, 'should be empty')
  })
  test('parseGoogleErrorDetails retryDelay "1.500s" → 1500ms', () => {
    const body = JSON.stringify({
      error: {
        details: [{
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '1.500s',
        }],
      },
    })
    const d = parseGoogleErrorDetails(body)
    assert(d.retryDelaySeconds === 1.5, `got ${d.retryDelaySeconds}`)
  })

  test('429 RESOURCE_EXHAUSTED without details routes through quota handling', () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        message: 'Resource has been exhausted (e.g. check quota).',
        status: 'RESOURCE_EXHAUSTED',
      },
    })
    const cls = classifyGeminiError(429, body)
    assert(cls.kind === 'retryable-quota', `wanted retryable-quota, got ${cls.kind}`)
    assert(isRotationCase(cls), 'should be a rotation case')
    assert(cls.details.status === 'RESOURCE_EXHAUSTED', `bad status: ${cls.details.status}`)
    assert(
      cls.details.message === 'Resource has been exhausted (e.g. check quota).',
      `bad message: ${cls.details.message}`,
    )
  })

  const quotaError = (details: unknown[], message = 'Resource has been exhausted (e.g. check quota).') => JSON.stringify({
    error: { code: 429, status: 'RESOURCE_EXHAUSTED', message, details },
  })
  const errorInfo = (reason: string, metadata?: Record<string, unknown>) => ({
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, metadata,
  })
  const quotaFailure = (violations: unknown[]) => ({
    '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations,
  })

  for (const reason of [
    'DAILY_LIMIT_EXCEEDED', 'DAILY_QUOTA_EXHAUSTED', 'WEEKLY_QUOTA_EXCEEDED',
    'MONTHLY_LIMIT_EXCEEDED', 'BILLING_HARD_LIMIT_REACHED', 'BILLING_LIMIT_EXCEEDED',
    'SPEND_LIMIT_EXCEEDED', 'INSUFFICIENT_G1_CREDITS_BALANCE', 'INSUFFICIENT_CREDITS',
  ]) {
    test(`429 structured ${reason} is terminal and never backs off`, () => {
      const cls = classifyGeminiError(429, quotaError([errorInfo(reason)]))
      assert(cls.kind === 'terminal-quota', `got ${cls.kind}`)
      assert(!isBackoffRetryCase(cls), 'must not retry an explicit cap')
    })
  }

  for (const metadata of [
    { quota_limit: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' },
    { quotaLimit: 'DailyGenerateContentRequests' },
    { quota_period: 'DAY' },
    { quotaUnit: '1/d/{project}' },
  ]) {
    test(`429 structured quota metadata ${JSON.stringify(metadata)} is terminal`, () => {
      const cls = classifyGeminiError(429, quotaError([errorInfo('RATE_LIMIT_EXCEEDED', metadata)]))
      assert(cls.kind === 'terminal-quota', `got ${cls.kind}`)
    })
  }

  test('429 daily QuotaFailure quotaId remains terminal when followed by RPM violations', () => {
    const cls = classifyGeminiError(429, quotaError([
      quotaFailure([{
        quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
        quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
        quotaDimensions: { model: 'gemini-3.1-pro', location: 'global' },
      }]),
      quotaFailure([{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }]),
      errorInfo('RATE_LIMIT_EXCEEDED'),
    ]))
    assert(cls.kind === 'terminal-quota', `got ${cls.kind}`)
    assert(cls.details.quotaFailures?.length === 2, 'should retain all violations')
    assert(cls.details.quotaFailures[0]?.quotaDimensions?.model === 'gemini-3.1-pro', 'dimensions lost')
  })

  test('daily token allowance is a quota cap, not a prompt length error', () => {
    const cls = classifyGeminiError(429, quotaError([
      quotaFailure([{ description: 'Daily token limit exceeded' }]),
    ], 'Daily token limit exceeded'))
    assert(cls.kind === 'terminal-quota', `got ${cls.kind}`)
  })

  test('message identifying a daily cap is terminal without details', () => {
    const cls = classifyGeminiError(429, quotaError([], 'You have reached your daily quota limit.'))
    assert(cls.kind === 'terminal-quota', `got ${cls.kind}`)
  })

  test('a later generic ErrorInfo cannot erase explicit credits exhaustion', () => {
    const cls = classifyGeminiError(429, quotaError([
      errorInfo('INSUFFICIENT_G1_CREDITS_BALANCE'), errorInfo('RESOURCE_EXHAUSTED'),
    ]))
    assert(cls.kind === 'terminal-quota', `got ${cls.kind}`)
    assert(cls.details.insufficientCredits, 'credit exhaustion lost')
  })

  for (const reason of ['RESOURCE_EXHAUSTED', 'QUOTA_EXHAUSTED', 'RATE_LIMIT_EXCEEDED', 'UNKNOWN_QUOTA']) {
    test(`429 ambiguous ${reason} remains retryable`, () => {
      const cls = classifyGeminiError(429, quotaError([errorInfo(reason)]))
      assert(cls.kind === 'retryable-quota', `got ${cls.kind}`)
    })
  }

  test('per-minute token allowance remains retryable and is not prompt-too-long', () => {
    const cls = classifyGeminiError(429, quotaError([
      quotaFailure([{ quotaId: 'GenerateTokensPerMinutePerProjectPerModel', description: 'Token limit exceeded' }]),
      errorInfo('RATE_LIMIT_EXCEEDED', { quota_limit: 'GenerateTokensPerMinutePerProjectPerModel' }),
    ]))
    assert(cls.kind === 'retryable-quota', `got ${cls.kind}`)
  })

  test('daily words outside quota fields do not mark a terminal cap', () => {
    const cls = classifyGeminiError(429, quotaError([
      errorInfo('RATE_LIMIT_EXCEEDED', { service: 'daily-cloudcode-pa.googleapis.com', model: 'daily-model', billing_account: 'daily-project' }),
      quotaFailure([{ subject: 'projects/daily', description: 'RPM exceeded' }]),
    ]))
    assert(cls.kind === 'retryable-quota', `got ${cls.kind}`)
  })

  test('Antigravity capacity message and subsecond reset stay retryable', () => {
    const cls = classifyGeminiError(429, quotaError([
      errorInfo('RATE_LIMIT_EXCEEDED', { quotaResetDelay: '479.417207ms', uiMessage: 'true' }),
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.479417207s' },
    ], 'You have exhausted your capacity on this model. Your quota will reset after 0s.'))
    assert(cls.kind === 'retryable-quota', `got ${cls.kind}`)
    assert(cls.retryAfterMs === 479, `got ${cls.retryAfterMs}`)
  })

  test('long metadata reset is exposed to retry policy without inferring a permanent quota cap', () => {
    const cls = classifyGeminiError(429, quotaError([
      errorInfo('RATE_LIMIT_EXCEEDED', { quotaResetDelay: '2h39m12.5s' }),
    ]))
    assert(cls.kind === 'retryable-quota', `got ${cls.kind}`)
    assert(cls.retryAfterMs === 9_552_500, `got ${cls.retryAfterMs}`)
  })

  for (const reverse of [false, true]) {
    test(`longest structured delay wins regardless of order (${reverse})`, () => {
      const details = [
        errorInfo('RATE_LIMIT_EXCEEDED', { quotaResetDelay: '45s' }),
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' },
      ]
      const cls = classifyGeminiError(429, quotaError(reverse ? details.reverse() : details))
      assert(cls.retryAfterMs === 45_000, `got ${cls.retryAfterMs}`)
    })
  }

  test('malformed detail fields cannot crash quota recovery', () => {
    const cls = classifyGeminiError(429, quotaError([
      null, 12, { '@type': 42 },
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: {}, metadata: { quota_period: 1 } },
      quotaFailure([null, 123, { quotaId: {} }]),
      { '@type': 'type.googleapis.com/google.rpc.Help', links: [null, { url: 'https://example.test', description: 42 }] },
      errorInfo('RATE_LIMIT_EXCEEDED', { quotaResetDelay: 'not-a-duration' }),
    ]))
    assert(cls.kind === 'retryable-quota', `got ${cls.kind}`)
    assert(cls.retryAfterMs === undefined, `got ${cls.retryAfterMs}`)
  })

  // ── Account refusals: verification first, bans, suspensions ─────
  // Body shapes from CLIProxyAPI (issue 7814), Antigravity-Manager and
  // AntigravityManager fixtures of Google's Code Assist 403s.
  const errorInfoDetail = (reason: string, metadata?: Record<string, string>, domain = 'cloudcode-pa.googleapis.com') => ({
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason,
    domain,
    ...(metadata && { metadata }),
  })
  const forbidden = (message: string, details: unknown[] = []) => JSON.stringify({
    error: { code: 403, message, status: 'PERMISSION_DENIED', details },
  }, null, 2)

  test('VALIDATION_REQUIRED with metadata.validation_url → validation-required with the link', () => {
    const cls = classifyGeminiError(403, forbidden('Verify your account to continue.', [
      errorInfoDetail('VALIDATION_REQUIRED', {
        validation_url: 'https://accounts.google.com/v3/signin/continue?plt=abc&flowName=x',
        validation_url_link_text: 'Verify your account',
      }),
    ]))
    assert(cls.kind === 'validation-required', `got ${cls.kind}`)
    assert(cls.details.validationLink === 'https://accounts.google.com/v3/signin/continue?plt=abc&flowName=x', `link=${cls.details.validationLink}`)
    assert(cls.details.validationDescription === 'Verify your account', `text=${cls.details.validationDescription}`)
    assert(!isBackoffRetryCase(cls) && !isRotationCase(cls) && !isReonboardCase(cls), 'must stop, not retry')
  })

  test('VALIDATION_REQUIRED on the cloudaicompanion domain is not mistaken for a stale project', () => {
    const cls = classifyGeminiError(403, forbidden('Verify your account', [
      errorInfoDetail('VALIDATION_REQUIRED', undefined, 'cloudaicompanion.googleapis.com'),
    ]))
    assert(cls.kind === 'validation-required', `got ${cls.kind}`)
    assert(cls.details.validationLink === undefined, `link=${cls.details.validationLink}`)
    assert(!isReonboardCase(cls), 'a verification must not trigger re-onboarding')
  })

  test('VALIDATION_REQUIRED reads gemini-cli shapes: validation_link, then the Help link that is not "Learn more"', () => {
    const fromMetadata = parseGoogleErrorDetails(forbidden('Verify', [
      errorInfoDetail('VALIDATION_REQUIRED', { validation_link: 'https://accounts.google.com/verify' }),
    ]))
    assert(fromMetadata.validationLink === 'https://accounts.google.com/verify', `link=${fromMetadata.validationLink}`)

    const fromHelp = parseGoogleErrorDetails(forbidden('Verify', [
      errorInfoDetail('VALIDATION_REQUIRED'),
      {
        '@type': 'type.googleapis.com/google.rpc.Help',
        links: [
          { description: 'Learn more', url: 'https://support.google.com/gemini?p=verify' },
          { description: 'Complete the account check', url: 'https://accounts.google.com/check' },
        ],
      },
    ]))
    assert(fromHelp.validationLink === 'https://accounts.google.com/check', `link=${fromHelp.validationLink}`)
    assert(fromHelp.learnMoreUrl === 'https://support.google.com/gemini?p=verify', `learn=${fromHelp.learnMoreUrl}`)
  })

  test('a link that is not https on a Google host is never shown', () => {
    const cls = classifyGeminiError(403, forbidden('Verify your account to continue.', [
      errorInfoDetail('VALIDATION_REQUIRED', { validation_url: 'https://accounts.google.com.evil.example/verify' }),
    ]))
    assert(cls.kind === 'validation-required', `got ${cls.kind}`)
    assert(cls.details.validationLink === undefined, `link=${cls.details.validationLink}`)

    const helpOnly = classifyGeminiError(403, forbidden('Please verify', [{
      '@type': 'type.googleapis.com/google.rpc.Help',
      links: [{ description: 'Verify your account', url: 'http://accounts.google.com/verify' }],
    }]))
    assert(helpOnly.kind !== 'validation-required', 'an http link alone made a verification notice')
    assert(helpOnly.details.validationLink === undefined, `link=${helpOnly.details.validationLink}`)
  })

  test('TOS_VIOLATION → account-blocked with the appeal form', () => {
    const cls = classifyGeminiError(403, forbidden(
      'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.',
      [errorInfoDetail('TOS_VIOLATION', {
        uiMessage: 'true',
        appeal_url: 'https://forms.gle/hGzM9MEUv2azZsrb9',
        appeal_url_link_text: 'Submit Appeal',
      })],
    ))
    assert(cls.kind === 'account-blocked', `got ${cls.kind}`)
    assert(cls.details.accountBlockReason === 'TOS_VIOLATION', `reason=${cls.details.accountBlockReason}`)
    assert(cls.details.appealUrl === 'https://forms.gle/hGzM9MEUv2azZsrb9', `appeal=${cls.details.appealUrl}`)
    assert(cls.details.appealLinkText === 'Submit Appeal', `text=${cls.details.appealLinkText}`)
    assert(!isBackoffRetryCase(cls) && !isRotationCase(cls) && !isReonboardCase(cls), 'a ban must not be retried')
  })

  test('a ban outranks a verification link in the same body', () => {
    const cls = classifyGeminiError(403, forbidden(
      'This account has been suspended for Terms of Service violations. Verify your account to continue.',
      [errorInfoDetail('TOS_VIOLATION', { validation_url: 'https://accounts.google.com/v3/signin/continue?plt=abc' })],
    ))
    assert(cls.kind === 'account-blocked', `got ${cls.kind}`)
  })

  test('a ban message without ErrorInfo is still a ban on 403, and only on 403', () => {
    const text = JSON.stringify({ error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service.' } })
    assert(classifyGeminiError(403, text).kind === 'account-blocked', 'ban text on 403')
    assert(classifyGeminiError(400, text).kind !== 'account-blocked', 'ban text on 400 must not count')
  })

  test('suspensions are account-blocked; enforcement metadata names SERVICE_SUSPENDED', () => {
    const suspended = classifyGeminiError(403, forbidden('Suspended', [errorInfoDetail('ACCOUNT_SUSPENDED')]))
    assert(suspended.kind === 'account-blocked', `got ${suspended.kind}`)
    const enforced = classifyGeminiError(403, forbidden('Disabled', [
      errorInfoDetail('PERMISSION_DENIED', { service_suspended_enforcement_id: 'enf-1' }),
    ]))
    assert(enforced.kind === 'account-blocked', `got ${enforced.kind}`)
    assert(enforced.details.accountBlockReason === 'SERVICE_SUSPENDED', `reason=${enforced.details.accountBlockReason}`)
  })

  test('an untyped detail counts for an account refusal only', () => {
    const banned = classifyGeminiError(403, forbidden('Disabled', [
      { reason: 'TOS_VIOLATION', metadata: { appeal_url: 'https://forms.gle/abc' } },
    ]))
    assert(banned.kind === 'account-blocked', `got ${banned.kind}`)
    assert(banned.details.appealUrl === 'https://forms.gle/abc', `appeal=${banned.details.appealUrl}`)
    const quota = classifyGeminiError(429, quotaError([{ reason: 'DAILY_LIMIT_EXCEEDED' }]))
    assert(quota.kind === 'retryable-quota', `untyped quota detail changed the class: ${quota.kind}`)
  })

  test('a project-level SERVICE_DISABLED 403 is not an account refusal', () => {
    const cls = classifyGeminiError(403, forbidden(
      'Cloud Code API has not been used in project 123456 before or it is disabled.',
      [
        {
          '@type': 'type.googleapis.com/google.rpc.Help',
          links: [{ description: 'Google developers console API activation', url: 'https://console.developers.google.com/apis/api/cloudaistudio.googleapis.com/overview?project=123456' }],
        },
        errorInfoDetail('SERVICE_DISABLED', { consumer: 'projects/123456' }, 'googleapis.com'),
      ],
    ))
    assert(cls.kind !== 'account-blocked' && cls.kind !== 'validation-required', `got ${cls.kind}`)
    assert(cls.details.reasons?.[0] === 'SERVICE_DISABLED', `reasons=${cls.details.reasons}`)
    assert(cls.details.learnMoreUrl?.startsWith('https://console.developers.google.com/'), `link=${cls.details.learnMoreUrl}`)
  })

  test('safeGoogleLink keeps https Google links and drops everything else', () => {
    for (const ok of [
      'https://accounts.google.com/v3/signin/continue?plt=abc',
      'https://forms.gle/hGzM9MEUv2azZsrb9',
      'https://support.google.com/gemini',
      'https://antigravity.google/docs',
      'https://goo.gle/x',
    ]) assert(safeGoogleLink(ok) === ok, `dropped ${ok}`)
    for (const bad of [
      'http://accounts.google.com/verify',
      'https://accounts.google.com.evil.example/verify',
      'https://evilgoogle.com/verify',
      'https://user:pw@accounts.google.com/verify',
      'https://accounts.google.com/a b',
      'javascript:alert(1)',
      'accounts.google.com/verify',
      42,
      undefined,
    ]) assert(safeGoogleLink(bad) === undefined, `kept ${String(bad)}`)
    assert(safeGoogleLink(`https://accounts.google.com/${String.fromCharCode(0x202e)}x`) === undefined, 'kept a bidi control')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()

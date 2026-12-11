/**
 * Account notices: what the user reads when Google wants the account
 * verified first, or has banned or suspended it.
 *
 * Run:  bun run src/lanes/gemini/account_notice.test.ts
 */

import {
  GoogleAccountActionError,
  describeGoogleAccountNotice,
  formatGoogleAccountNotice,
  googleAccountNoticeContextFor,
  googleAccountNoticeFromBody,
  googleAccountNoticeOf,
  summarizeGoogleError,
  type GoogleAccountNotice,
} from './account_notice.js'
import { classifyGeminiError, parseGoogleErrorDetails } from './quota.js'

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

const VERIFY_LINK = 'https://accounts.google.com/v3/signin/continue?plt=abc&flowName=x'
const APPEAL_LINK = 'https://forms.gle/hGzM9MEUv2azZsrb9'
const BAN_MESSAGE = 'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.'

// Google pretty-prints its errors, which is why the old 180-character cut
// showed field names and whitespace but never the link.
const validationBody = JSON.stringify({
  error: {
    code: 403,
    message: 'Verify your account to continue.',
    status: 'PERMISSION_DENIED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'VALIDATION_REQUIRED',
      domain: 'cloudcode-pa.googleapis.com',
      metadata: { validation_url: VERIFY_LINK, validation_url_link_text: 'Verify your account' },
    }],
  },
}, null, 2)

const banBody = JSON.stringify({
  error: {
    code: 403,
    message: BAN_MESSAGE,
    status: 'PERMISSION_DENIED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'TOS_VIOLATION',
      domain: 'cloudcode-pa.googleapis.com',
      metadata: { uiMessage: 'true', appeal_url: APPEAL_LINK, appeal_url_link_text: 'Submit Appeal' },
    }],
  },
}, null, 2)

const antigravity = { product: 'Antigravity', recheckCommand: '/login antigravity', suggestApiKeys: true }

function main(): void {
  console.log('account notices:')

  test('the verification link reaches the user whole, on a line of its own', () => {
    const notice = googleAccountNoticeFromBody(403, validationBody)
    assert(notice?.kind === 'validation-required', `notice=${JSON.stringify(notice)}`)
    const text = formatGoogleAccountNotice(notice!, antigravity)
    const lines = text.split('\n')
    assert(lines[0] === 'Google needs you to verify this Google account before Antigravity can use it.', `headline=${lines[0]}`)
    assert(lines.includes(`  ${VERIFY_LINK}`), `link line missing:\n${text}`)
    assert(text.includes('Then send your message again.'), text)
    assert(!text.includes('Google said:'), 'repeated the generic "Verify your account" message')
    assert(!text.includes('"error"') && !text.includes('PERMISSION_DENIED'), 'raw JSON leaked into the notice')
  })

  test('without a link, the user is told where Tau shows it', () => {
    const notice: GoogleAccountNotice = { kind: 'validation-required', message: 'Verify your account' }
    const chat = formatGoogleAccountNotice(notice, antigravity)
    assert(chat.includes('Google did not include the verification link in this reply.'), chat)
    assert(chat.includes('Run `/login antigravity`'), chat)
    const login = describeGoogleAccountNotice(notice, { ...antigravity, atLogin: true })
    assert(login.next.some(line => line.startsWith('Send a message')), JSON.stringify(login))
    assert(!login.next.some(line => line.includes('/login')), 'the login screen told the user to log in')
    const gemini = formatGoogleAccountNotice(notice, { product: 'Gemini' })
    assert(!gemini.includes('/login antigravity'), gemini)
  })

  test('Google\'s message is kept when it says more than "verify your account"', () => {
    const text = formatGoogleAccountNotice(
      { kind: 'validation-required', link: VERIFY_LINK, message: 'We detected unusual activity. Verify your account.' },
      antigravity,
    )
    assert(text.includes('Google said: We detected unusual activity. Verify your account.'), text)
  })

  test('a ban names the reason, quotes Google and gives the appeal form', () => {
    const notice = googleAccountNoticeFromBody(403, banBody)
    assert(notice?.kind === 'account-blocked', `notice=${JSON.stringify(notice)}`)
    const text = formatGoogleAccountNotice(notice!, antigravity)
    const lines = text.split('\n')
    assert(lines[0] === 'Google has disabled Antigravity on this account for a Terms of Service violation (TOS_VIOLATION).', `headline=${lines[0]}`)
    assert(text.includes(`Google said: ${BAN_MESSAGE}`), text)
    assert(text.includes('To ask Google to restore access, use its appeal form ("Submit Appeal"):'), text)
    assert(lines.includes(`  ${APPEAL_LINK}`), `appeal line missing:\n${text}`)
    assert(text.includes('Signing in again will not lift this.'), text)
    assert(text.includes('GEMINI_API_KEY'), 'no supported alternative named')
    const plain = formatGoogleAccountNotice(notice!, { product: 'Gemini' })
    assert(!plain.includes('GEMINI_API_KEY'), 'API keys suggested outside Antigravity')
  })

  test('suspensions and organization blocks read as what they are', () => {
    const headline = (reason: string) => describeGoogleAccountNotice({ kind: 'account-blocked', reason }, antigravity).headline
    assert(headline('ACCOUNT_SUSPENDED').startsWith('Google has suspended this account\'s access to Antigravity'), headline('ACCOUNT_SUSPENDED'))
    assert(headline('USER_DISABLED').startsWith('Google has disabled this account\'s access to Antigravity'), headline('USER_DISABLED'))
    assert(headline('ORG_RESTRICTION_VIOLATION').startsWith('This account\'s organization does not allow Antigravity'), headline('ORG_RESTRICTION_VIOLATION'))
    assert(headline('WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT').includes('Terms of Service'), headline('WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT'))
  })

  test('the lane finds the notice on a classified request error or a setup error', () => {
    const requestError = { status: 403, body: banBody, classification: classifyGeminiError(403, banBody) }
    assert(googleAccountNoticeOf(requestError)?.kind === 'account-blocked', 'request error')

    const setupNotice: GoogleAccountNotice = { kind: 'validation-required', link: VERIFY_LINK }
    const setupError = new GoogleAccountActionError(setupNotice, antigravity)
    assert(googleAccountNoticeOf(setupError) === setupNotice, 'setup error')
    assert(setupError.status === 403 && setupError.kind === 'validation-required', 'setup error fields')
    assert(setupError.message === formatGoogleAccountNotice(setupNotice, antigravity), 'setup error message')

    const generic = JSON.stringify({ error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } })
    assert(googleAccountNoticeOf({ status: 403, classification: classifyGeminiError(403, generic) }) === null, 'generic 403')
    assert(googleAccountNoticeOf(new Error('fetch failed')) === null, 'network error')
    assert(googleAccountNoticeOf(null) === null && googleAccountNoticeOf('x') === null, 'non-objects')
    assert(googleAccountNoticeOf({ googleAccountNotice: { kind: 'account-blocked' } }) === null, 'a malformed carried notice')
  })

  test('the executor picks the wording: Antigravity gets its recheck and the supported keys', () => {
    const agy = googleAccountNoticeContextFor('antigravity')
    assert(agy.product === 'Antigravity' && agy.recheckCommand === '/login antigravity' && agy.suggestApiKeys === true, JSON.stringify(agy))
    for (const executor of ['cli', undefined] as const) {
      const other = googleAccountNoticeContextFor(executor)
      assert(other.product === 'Gemini' && !other.recheckCommand && !other.suggestApiKeys, JSON.stringify(other))
    }
  })

  test('any other Google error reads as its message, reason codes and link', () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        message: 'Permission   denied on resource\nproject fixture-project.',
        status: 'PERMISSION_DENIED',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'AI_POLICY_REQUIRED' },
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'AI_POLICY_REQUIRED' },
          { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Policy', url: 'https://support.google.com/policy' }] },
        ],
      },
    }, null, 2)
    const summary = summarizeGoogleError(parseGoogleErrorDetails(body))
    assert(summary === [
      'Permission denied on resource project fixture-project.',
      'Google\'s reason: AI_POLICY_REQUIRED',
      'Link from Google: https://support.google.com/policy',
    ].join('\n'), `summary=${summary}`)
    assert(summarizeGoogleError(parseGoogleErrorDetails('not json')) === null, 'raw text has no summary')
    assert(summarizeGoogleError(undefined) === null, 'no details')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()

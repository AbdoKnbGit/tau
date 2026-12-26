import { afterAll, beforeEach, expect, mock, test } from 'bun:test'

// The transports are tested without the model picker and its build-only imports.
mock.module('./providers/gemini_provider.js', () => ({ resolveCliModelsForPicker: () => [] }))
const { codexApi } = await import('../../lanes/codex/api.js')
const { geminiApi } = await import('../../lanes/gemini/api.js')
const { extractConnectionErrorDetails, isCertificateError } = await import('./errorUtils.js')

const withCode = (code: string, cause?: unknown) => Object.assign(new Error(code), { code, cause })
const fetchFailed = (code: string) => new TypeError('fetch failed', { cause: withCode(code) })

const REFUSED = [
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED', 'CERT_REVOKED', 'CERT_REJECTED',
  'CERT_UNTRUSTED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_CHAIN_TOO_LONG',
  'PATH_LENGTH_EXCEEDED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH',
]
const PASSING = [
  'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'UND_ERR_SOCKET', 'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
]

test('a refused certificate is told from failures that pass', () => {
  for (const code of REFUSED) {
    expect(isCertificateError(fetchFailed(code))).toBe(true)
    expect(isCertificateError(new Error('lane error', { cause: fetchFailed(code) }))).toBe(true)
    // A proxy puts its own code in front.
    expect(isCertificateError(withCode('UND_ERR_PRX_TLS', withCode(code)))).toBe(true)
    // Still one of the errors the login screens explain.
    expect(extractConnectionErrorDetails(fetchFailed(code))).toMatchObject({ code, isSSLError: true })
  }
  for (const code of PASSING) expect(isCertificateError(fetchFailed(code))).toBe(false)
  expect(extractConnectionErrorDetails(fetchFailed('ERR_TLS_HANDSHAKE_TIMEOUT'))?.isSSLError).toBe(true)
  const circular: { cause?: unknown } = {}
  circular.cause = circular
  for (const other of [null, undefined, 'CERT_HAS_EXPIRED', 7, circular, new Error('CERT_HAS_EXPIRED')]) {
    expect(isCertificateError(other)).toBe(false)
  }
})

const originalFetch = globalThis.fetch
let requests = 0
beforeEach(() => {
  requests = 0
  globalThis.fetch = (async () => {
    requests++
    throw fetchFailed('SELF_SIGNED_CERT_IN_CHAIN')
  }) as unknown as typeof fetch
})
afterAll(() => {
  globalThis.fetch = originalFetch
  geminiApi.configure({ apiKey: undefined })
})

test('the OpenAI transport does not send a refused request again', async () => {
  const error = await codexApi.createResponse({ model: 'gpt-fixture', input: [] } as never).catch(error => error)
  expect(isCertificateError(error)).toBe(true)
  expect(requests).toBe(1)
})

test('the Gemini transport does not send a refused request again', async () => {
  geminiApi.configure({ apiKey: 'test-key' })
  const error = await (async () => {
    for await (const _ of geminiApi.streamGenerateContent({ model: 'gemini-2.5-pro', contents: [] })) { /* none */ }
  })().catch(error => error)
  expect(isCertificateError(error)).toBe(true)
  expect(requests).toBe(1)
})

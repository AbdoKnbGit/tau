/**
 * Gemini error classifier — port of gemini-cli's googleQuotaErrors.ts.
 *
 * Google's API packs rich error metadata into the response body's
 * `error.details[]` array using gRPC types:
 *
 *   - type.googleapis.com/google.rpc.ErrorInfo      — reason + domain + metadata
 *   - type.googleapis.com/google.rpc.QuotaFailure   — per-quota violation records
 *   - type.googleapis.com/google.rpc.RetryInfo      — retryDelay (seconds string)
 *   - type.googleapis.com/google.rpc.Help           — links + descriptions
 *
 * We read these to tell the difference between:
 *   - transient          — retry with backoff, same credential
 *   - retryable-quota    — rotate credential, then retry
 *   - terminal-quota     — stop trying this credential; surface to user
 *   - auth-stale         — refresh auth / re-onboard; retry once
 *   - prompt-too-long    — do NOT retry; surface to query.ts reactive compact
 *   - validation-required — user must click a link; surface banner
 *   - account-blocked    — Google refused the account itself (a ban or a
 *                          suspension); never retry, signing in again won't help
 *   - non-retryable      — real error, surface to user
 *
 * Reference: reference/gemini-cli-main/packages/core/src/utils/googleQuotaErrors.ts
 */

import { saysConversationTooLong } from '../../services/api/transport_error.js'

export type GeminiErrorKind =
  | 'transient'
  | 'retryable-quota'
  | 'terminal-quota'
  | 'auth-stale'
  | 'prompt-too-long'
  | 'validation-required'
  | 'account-blocked'
  | 'non-retryable'

export interface GoogleErrorDetails {
  code?: number
  message?: string
  status?: string
  reason?: string
  domain?: string
  metadata?: Record<string, string>
  quotaFailures?: Array<{
    subject?: string
    description?: string
    quotaMetric?: string
    quotaId?: string
    quotaDimensions?: Record<string, string>
  }>
  retryDelaySeconds?: number
  /** ErrorInfo reasons, in the order Google listed them. */
  reasons?: string[]
  /** An ErrorInfo reason of VALIDATION_REQUIRED, with or without a link. */
  validationRequired?: boolean
  validationLink?: string
  validationDescription?: string
  learnMoreUrl?: string
  /** Why Google refused the account itself: a ban or a suspension. */
  accountBlockReason?: string
  /** Google's appeal form for that refusal, and its label for it. */
  appealUrl?: string
  appealLinkText?: string
  insufficientCredits?: boolean
  terminalQuota?: boolean
}

export interface ClassifiedGeminiError {
  kind: GeminiErrorKind
  retryAfterMs?: number
  details: GoogleErrorDetails
}

// ─── Body parsing ────────────────────────────────────────────────

const TERMINAL_QUOTA_REASONS = new Set([
  'DAILY_LIMIT_EXCEEDED', 'DAILY_QUOTA_EXCEEDED', 'DAILY_QUOTA_EXHAUSTED',
  'WEEKLY_LIMIT_EXCEEDED', 'WEEKLY_QUOTA_EXCEEDED', 'WEEKLY_QUOTA_EXHAUSTED',
  'MONTHLY_LIMIT_EXCEEDED', 'MONTHLY_QUOTA_EXCEEDED', 'MONTHLY_QUOTA_EXHAUSTED',
  'BILLING_LIMIT_EXCEEDED', 'BILLING_QUOTA_EXCEEDED', 'BILLING_HARD_LIMIT_REACHED',
  'BILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED', 'PROJECT_SPEND_LIMIT_EXCEEDED',
  'SPEND_LIMIT_EXCEEDED', 'SPENDING_LIMIT_EXCEEDED', 'SPENDING_LIMIT_REACHED',
  'INSUFFICIENT_G1_CREDITS_BALANCE', 'INSUFFICIENT_CREDITS', 'CREDITS_EXHAUSTED',
])

function quotaIdentifier(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_')
}

function isLongPeriodQuota(value: string): boolean {
  const identifier = quotaIdentifier(value)
  return /(?:^|_)(?:DAILY|WEEKLY|MONTHLY|PER_(?:DAY|WEEK|MONTH))(?:_|$)/.test(identifier)
    || /^(?:DAY|WEEK|MONTH)$/.test(identifier)
    || /^1\/(?:d|day|wk|week|mo|month)(?:\/|$)/i.test(value)
}

function hasExplicitQuotaCap(metadata: Record<string, string>): boolean {
  return Object.entries(metadata).some(([key, value]) => (
    /^(?:QUOTA_(?:LIMIT|LIMIT_NAME|ID|METRIC|PERIOD|UNIT|TYPE)|LIMIT_(?:NAME|TYPE|PERIOD))$/.test(quotaIdentifier(key))
    && (isLongPeriodQuota(value) || TERMINAL_QUOTA_REASONS.has(quotaIdentifier(value)))
  ))
}

function hasExplicitCapMessage(message: string): boolean {
  // A generic "quota exhausted" or "capacity" message is not proof of a
  // terminal cap: the same account may recover on the next short retry.
  return /\b(?:daily|weekly|monthly|billing|spend(?:ing)?)\s+(?:\w+\s+){0,2}(?:quota|limit|cap)\b.{0,40}\b(?:exceeded|exhausted|reached)\b/i.test(message)
    || /\b(?:exceeded|exhausted|reached)\b.{0,40}\b(?:daily|weekly|monthly|billing|spend(?:ing)?)\s+(?:\w+\s+){0,2}(?:quota|limit|cap)\b/i.test(message)
}

function stringFields(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

/**
 * ErrorInfo reasons for an account Google has refused outright: banned for a
 * Terms of Service violation, blocked by its organization, or suspended.
 * Retrying or signing in again cannot change any of them.
 */
const ACCOUNT_BLOCK_REASONS = new Set([
  'TOS_VIOLATION',
  'TOS_VIOLATION_CONTACT_SUPPORT',
  'WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT',
  'ORG_RESTRICTION_VIOLATION',
  'ACCOUNT_SUSPENDED',
  'SERVICE_SUSPENDED',
  'USER_SUSPENDED',
  'ACCOUNT_DISABLED',
  'USER_DISABLED',
])

/** Google's ban message, for a body whose ErrorInfo did not survive. */
const TOS_BAN_MESSAGE = /violation of (?:the )?terms of service|service has been disabled in this account/i

const GOOGLE_LINK_HOSTS = ['google.com', 'forms.gle', 'goo.gle', 'g.co']

/**
 * The link as given when it is https on a Google host, else undefined. These
 * links are printed for the user to open, so an error body cannot put any
 * other address in front of them.
 */
export function safeGoogleLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const link = value.trim()
  if (!link || link.length > 2048) return undefined
  for (let i = 0; i < link.length; i++) {
    const code = link.charCodeAt(i)
    if (code <= 0x20 || code >= 0x7f) return undefined
  }
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined
  const host = url.hostname.toLowerCase()
  const isGoogle = host.endsWith('.google')
    || GOOGLE_LINK_HOSTS.some(base => host === base || host.endsWith(`.${base}`))
  return isGoogle ? link : undefined
}

function linkText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim().replace(/\s+/g, ' ').slice(0, 100)
  return text || undefined
}

/** RetryInfo uses protobuf seconds; Antigravity metadata also uses Go durations. */
function durationSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^(?:\d+(?:\.\d+)?(?:ms|us|ns|h|m|s))+$/.test(value)) return undefined
  const scales: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, us: 0.000001, ns: 0.000000001 }
  let seconds = 0
  for (const part of value.matchAll(/(\d+(?:\.\d+)?)(ms|us|ns|h|m|s)/g)) {
    seconds += Number(part[1]) * scales[part[2]!]!
  }
  return Number.isFinite(seconds) ? seconds : undefined
}

/**
 * Best-effort parse of a Google API error body.
 *
 * Accepts:
 *   - JSON `{ error: { code, message, details[] } }` (generativelanguage)
 *   - JSON `{ code, message, details[] }` (Code Assist wrapped)
 *   - Raw text (falls through with just the raw message)
 *
 * Never throws — returns the best-interpreted details we could extract.
 */
export function parseGoogleErrorDetails(body: string): GoogleErrorDetails {
  if (!body) return {}

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return {}
  }

  if (!parsed || typeof parsed !== 'object') return {}

  const root = (parsed as { error?: unknown }).error ?? parsed
  if (!root || typeof root !== 'object') return {}

  const details = (root as { details?: unknown[] }).details ?? []
  const out: GoogleErrorDetails = {}

  const code = (root as { code?: unknown }).code
  if (typeof code === 'number') out.code = code
  const message = (root as { message?: unknown }).message
  if (typeof message === 'string') {
    out.message = message
    if (hasExplicitCapMessage(message)) out.terminalQuota = true
  }
  const status = (root as { status?: unknown }).status
  if (typeof status === 'string') {
    out.status = status
    // Some Code Assist quota responses only set error.status and omit
    // details[].reason; keep a reason-like value so callers can branch
    // without reparsing the raw body.
    out.reason ??= status
  }

  let infoValidationLink: string | undefined
  let infoValidationText: string | undefined
  const helpLinks: Array<{ url: string; description: string }> = []
  let helpAppeal: { url: string; description: string } | undefined

  // VALIDATION_REQUIRED, a ban or a suspension. Google's Antigravity bodies
  // carry the link in the same ErrorInfo: metadata.validation_url (gemini-cli
  // reads validation_link) and metadata.appeal_url.
  const noteAccountReason = (reason: unknown, metadata?: Record<string, string>): void => {
    const id = typeof reason === 'string' ? reason.trim().toUpperCase() : ''
    if (id === 'VALIDATION_REQUIRED') {
      out.validationRequired = true
      infoValidationLink ??= safeGoogleLink(metadata?.validation_url) ?? safeGoogleLink(metadata?.validation_link)
      infoValidationText ??= linkText(metadata?.validation_url_link_text)
    }
    const blockReason = ACCOUNT_BLOCK_REASONS.has(id)
      ? id
      : metadata?.service_suspended_enforcement_id?.trim() ? 'SERVICE_SUSPENDED' : undefined
    if (blockReason) {
      out.accountBlockReason ??= blockReason
      out.appealUrl ??= safeGoogleLink(metadata?.appeal_url)
      out.appealLinkText ??= linkText(metadata?.appeal_url_link_text)
    }
  }

  for (const d of Array.isArray(details) ? details : []) {
    if (!d || typeof d !== 'object') continue
    const type = (d as { '@type'?: unknown })['@type']
    if (typeof type !== 'string') {
      // An untyped detail is trusted for an account-level refusal only.
      noteAccountReason((d as { reason?: unknown }).reason, stringFields((d as { metadata?: unknown }).metadata))
      continue
    }

    if (type.endsWith('ErrorInfo')) {
      const info = d as {
        reason?: unknown
        domain?: unknown
        metadata?: unknown
      }
      if (typeof info.reason === 'string') {
        out.reason = info.reason
        ;(out.reasons ??= []).push(info.reason)
        if (TERMINAL_QUOTA_REASONS.has(quotaIdentifier(info.reason))) out.terminalQuota = true
      }
      if (typeof info.domain === 'string') out.domain = info.domain
      const metadata = stringFields(info.metadata)
      if (metadata) {
        out.metadata = { ...out.metadata, ...metadata }
        if (hasExplicitQuotaCap(metadata)) out.terminalQuota = true
        const resetDelay = durationSeconds(metadata.quotaResetDelay)
        if (resetDelay !== undefined) out.retryDelaySeconds = Math.max(out.retryDelaySeconds ?? 0, resetDelay)
      }
      if (typeof info.reason === 'string' && quotaIdentifier(info.reason) === 'INSUFFICIENT_G1_CREDITS_BALANCE') {
        out.insufficientCredits = true
      }
      noteAccountReason(info.reason, metadata)
    } else if (type.endsWith('QuotaFailure')) {
      const qf = d as {
        violations?: unknown[]
      }
      if (Array.isArray(qf.violations)) {
        for (const value of qf.violations) {
          const violation = stringFields(value)
          if (!violation) continue
          const quotaDimensions = stringFields((value as { quotaDimensions?: unknown }).quotaDimensions)
          ;(out.quotaFailures ??= []).push({
            subject: violation.subject,
            description: violation.description,
            quotaMetric: violation.quotaMetric,
            quotaId: violation.quotaId,
            quotaDimensions,
          })
          if (
            [violation.quotaId, violation.quotaMetric].some(v => v !== undefined && isLongPeriodQuota(v))
            || (violation.description !== undefined && hasExplicitCapMessage(violation.description))
            || (quotaDimensions !== undefined && hasExplicitQuotaCap(quotaDimensions))
          ) out.terminalQuota = true
        }
      }
    } else if (type.endsWith('RetryInfo')) {
      const retryDelay = durationSeconds((d as { retryDelay?: unknown }).retryDelay)
      if (retryDelay !== undefined) out.retryDelaySeconds = Math.max(out.retryDelaySeconds ?? 0, retryDelay)
    } else if (type.endsWith('Help')) {
      const help = d as {
        links?: Array<{ url?: string; description?: string }>
      }
      if (Array.isArray(help.links)) {
        for (const link of help.links) {
          if (!link || typeof link.url !== 'string') continue
          const url = safeGoogleLink(link.url)
          if (!url) continue
          const description = typeof link.description === 'string' ? link.description : ''
          const desc = description.toLowerCase()
          helpLinks.push({ url, description })
          if (desc.includes('validat') || desc.includes('verify')) {
            out.validationLink = url
            out.validationDescription = description || undefined
          } else if (desc.includes('appeal')) {
            helpAppeal ??= { url, description }
          } else if (desc.includes('learn more') || !out.learnMoreUrl) {
            out.learnMoreUrl = url
          }
        }
      }
    }
  }

  if (out.validationRequired) {
    // The VALIDATION_REQUIRED detail's own link first, then a Help link
    // labelled as a verification, then the first other Help link (where
    // gemini-cli reads it); a "Learn more" page is never the link to open.
    const isLearnMore = (link: { url: string; description: string }): boolean =>
      link.description.toLowerCase().includes('learn more')
      || new URL(link.url).hostname.toLowerCase() === 'support.google.com'
    const firstOther = helpLinks.find(link =>
      !isLearnMore(link) && !link.description.toLowerCase().includes('appeal'))
    out.validationLink = infoValidationLink ?? out.validationLink ?? firstOther?.url
    out.validationDescription = infoValidationText ?? out.validationDescription
    if (out.learnMoreUrl && out.learnMoreUrl === out.validationLink) {
      out.learnMoreUrl = helpLinks.find(isLearnMore)?.url
    }
  }
  out.appealUrl ??= helpAppeal?.url
  if (helpAppeal && out.appealUrl === helpAppeal.url) out.appealLinkText ??= linkText(helpAppeal.description)

  return out
}

// ─── Classification ──────────────────────────────────────────────

/**
 * Classify a Gemini API error by HTTP status + body text.
 *
 * Caller holds the HTTP status separately because the body sometimes
 * lies about `code` (e.g. 200 body with `error.code: 500` envelope).
 * The status wins unless the body's `code` disagrees and claims a
 * quota/validation case we'd otherwise miss.
 */
export function classifyGeminiError(
  status: number,
  body: string,
): ClassifiedGeminiError {
  const details = parseGoogleErrorDetails(body)
  const lowered = body.toLowerCase()
  const retryAfterMs = details.retryDelaySeconds != null
    ? Math.max(0, Math.round(details.retryDelaySeconds * 1000))
    : undefined

  // Prompt-too-long wins regardless of status (some upstreams return 400,
  // some return 200 with an inline error envelope).
  if (
    lowered.includes('prompt is too long')
    || (lowered.includes('token limit') && status !== 429 && !details.terminalQuota)
    || lowered.includes('context window')
    || lowered.includes('context length')
    || (status !== 429 && saysConversationTooLong(body))
    || details.reason === 'PROMPT_TOO_LONG'
  ) {
    return { kind: 'prompt-too-long', details }
  }

  // Google refused the account itself: a ban, an organization block or a
  // suspension. It outranks a verification link in the same body, and it
  // is checked before the 403 re-onboard case so that no retry, token
  // refresh or onboarding is spent on it.
  if (
    !details.accountBlockReason
    && status === 403
    && !details.reasons?.length
    && details.message
    && TOS_BAN_MESSAGE.test(details.message)
  ) {
    details.accountBlockReason = 'TOS_VIOLATION'
  }
  if (details.accountBlockReason) {
    return { kind: 'account-blocked', details }
  }

  // Validation-required: Google wants the user to verify the account (a
  // link, often a phone check) before quota flows. Can come on 403 or 400.
  if (details.validationRequired || details.validationLink) {
    return { kind: 'validation-required', details }
  }

  if (status === 401) {
    return { kind: 'auth-stale', details }
  }

  if (status === 403) {
    // Stale-project 403 is the cloudaicompanion re-onboard case.
    if (
      /cloudaicompanion|does not have permission|project might not exist/i.test(body)
    ) {
      return { kind: 'auth-stale', details }
    }
    // Antigravity surfaces "restricted_client" when the token scopes are
    // wrong — that's terminal, user must re-auth.
    if (lowered.includes('restricted_client')) {
      return { kind: 'non-retryable', details }
    }
    // Insufficient credits = terminal quota on this credential.
    if (details.insufficientCredits) {
      return { kind: 'terminal-quota', details, retryAfterMs }
    }
    return { kind: 'terminal-quota', details, retryAfterMs }
  }

  if (status === 429) {
    // Split: if ErrorInfo says it's a terminal quota (daily cap, billing
    // exhausted) we don't retry this credential. Otherwise transient.
    if (details.insufficientCredits || details.terminalQuota) {
      return { kind: 'terminal-quota', details, retryAfterMs }
    }
    return { kind: 'retryable-quota', details, retryAfterMs }
  }

  if (status === 400) {
    // Bad request — not retryable unless it's prompt-too-long (handled above).
    return { kind: 'non-retryable', details }
  }

  if (status === 499) {
    // Client closed — treat as transient, the caller already aborted or
    // the connection flapped.
    return { kind: 'transient', details, retryAfterMs }
  }

  if (status === 503) {
    // Google returns 503 UNAVAILABLE when a specific model is out of
    // capacity ("No capacity available for model X"). That's a per-account
    // quota signal: rotating to a different Antigravity account on retry
    // usually succeeds. Classify as retryable-quota so recordRateLimit
    // fires in api.ts and _tokenForModel hops accounts on the next attempt.
    // Single-account users still get backoff retry (isBackoffRetryCase
    // covers retryable-quota) — no regression for them.
    const isCapacityOrUnavailable =
      lowered.includes('no capacity')
      || lowered.includes('"status":"unavailable"')
      || lowered.includes('"status": "unavailable"')
      || details.reason === 'RESOURCE_EXHAUSTED'
    if (isCapacityOrUnavailable) {
      return { kind: 'retryable-quota', details, retryAfterMs }
    }
    return { kind: 'transient', details, retryAfterMs }
  }

  if (status >= 500 && status < 600) {
    return { kind: 'transient', details, retryAfterMs }
  }

  return { kind: 'non-retryable', details }
}

// ─── Retry-policy helpers ────────────────────────────────────────

/** Does the classified error warrant an immediate re-onboard + retry? */
export function isReonboardCase(cls: ClassifiedGeminiError): boolean {
  return cls.kind === 'auth-stale'
}

/** Does the classified error warrant a credential rotation before retry? */
export function isRotationCase(cls: ClassifiedGeminiError): boolean {
  return cls.kind === 'retryable-quota' || cls.kind === 'terminal-quota'
}

/** Should the outer retryWithBackoff loop retry without intervention? */
export function isBackoffRetryCase(cls: ClassifiedGeminiError): boolean {
  return cls.kind === 'transient' || cls.kind === 'retryable-quota'
}

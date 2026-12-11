/**
 * What Tau tells the user when Google refuses the account rather than one
 * request: a verification Google wants done first (VALIDATION_REQUIRED), or a
 * ban or suspension (TOS_VIOLATION and the like). Both arrive as 403s, and
 * both used to reach the user as the first 180 characters of raw JSON, which
 * cut off the verification or appeal link.
 *
 * Used by the Gemini lane for request errors and by Code Assist setup
 * (loadCodeAssist, onboardUser and the login check). A leaf module: it
 * imports only the error classifier, so it can be tested on its own.
 */

import { classifyGeminiError, type GoogleErrorDetails } from './quota.js'

export type GoogleAccountNotice =
  | {
    kind: 'validation-required'
    /** Where the user verifies the account; absent when Google sent none. */
    link?: string
    learnMoreUrl?: string
    /** Google's own message. */
    message?: string
  }
  | {
    kind: 'account-blocked'
    /** TOS_VIOLATION, ACCOUNT_SUSPENDED and the like. */
    reason: string
    appealUrl?: string
    appealLinkText?: string
    message?: string
  }

export interface GoogleAccountNoticeContext {
  /** The service Google refused: "Antigravity", "Gemini" or "Gemini Code Assist". */
  product: string
  /** The command that checks the account again, when Tau has one. */
  recheckCommand?: string
  /** After a ban, name the officially supported keys (Antigravity only). */
  suggestApiKeys?: boolean
  /** Shown by `/login`, before any message was sent. */
  atLogin?: boolean
}

/** The wording for a Code Assist executor: Antigravity, or Gemini for the rest. */
export function googleAccountNoticeContextFor(
  executor: 'cli' | 'antigravity' | undefined,
): GoogleAccountNoticeContext {
  return executor === 'antigravity'
    ? { product: 'Antigravity', recheckCommand: '/login antigravity', suggestApiKeys: true }
    : { product: 'Gemini' }
}

/** The notice for an already classified error, or null for any other kind. */
export function googleAccountNoticeFromDetails(
  kind: string | undefined,
  details: GoogleErrorDetails | undefined,
): GoogleAccountNotice | null {
  if (!details) return null
  const message = details.message?.trim() || undefined
  if (kind === 'account-blocked' && details.accountBlockReason) {
    return {
      kind: 'account-blocked',
      reason: details.accountBlockReason,
      appealUrl: details.appealUrl,
      appealLinkText: details.appealLinkText,
      message,
    }
  }
  if (kind === 'validation-required') {
    return {
      kind: 'validation-required',
      link: details.validationLink,
      learnMoreUrl: details.learnMoreUrl,
      message,
    }
  }
  return null
}

/**
 * Google's message, reason codes and link for any other parsed error, so a
 * 401 or 403 reads as Google's words rather than the start of the raw JSON.
 * Null when the body carried no message.
 */
export function summarizeGoogleError(details: GoogleErrorDetails | undefined): string | null {
  const message = typeof details?.message === 'string' ? details.message.replace(/\s+/g, ' ').trim() : ''
  if (!message) return null
  const reasons = [...new Set((details?.reasons ?? []).filter(reason => typeof reason === 'string' && reason.trim()))]
  return [
    message.length > 600 ? `${message.slice(0, 600)}...` : message,
    ...(reasons.length > 0 ? [`Google's reason: ${reasons.join(', ')}`] : []),
    ...(details?.learnMoreUrl ? [`Link from Google: ${details.learnMoreUrl}`] : []),
  ].join('\n')
}

/** A raw error body from Code Assist, read as an account refusal or null. */
export function googleAccountNoticeFromBody(status: number, body: string): GoogleAccountNotice | null {
  const classified = classifyGeminiError(status, body)
  return googleAccountNoticeFromDetails(classified.kind, classified.details)
}

function isGoogleAccountNotice(value: unknown): value is GoogleAccountNotice {
  if (!value || typeof value !== 'object') return false
  const notice = value as { kind?: unknown; reason?: unknown }
  return notice.kind === 'validation-required'
    || (notice.kind === 'account-blocked' && typeof notice.reason === 'string')
}

/**
 * The notice behind an error the lane caught: one thrown by Code Assist setup
 * (GoogleAccountActionError) or a classified request error (GeminiApiError).
 */
export function googleAccountNoticeOf(err: unknown): GoogleAccountNotice | null {
  if (!err || typeof err !== 'object') return null
  const carried = (err as { googleAccountNotice?: unknown }).googleAccountNotice
  if (isGoogleAccountNotice(carried)) return carried
  const classification = (err as {
    classification?: { kind?: string; details?: GoogleErrorDetails }
  }).classification
  return googleAccountNoticeFromDetails(classification?.kind, classification?.details)
}

export interface GoogleAccountNoticeText {
  headline: string
  /** Google's own words, when they add something to the headline. */
  googleSaid?: string
  /** The sentence that introduces the link. */
  linkIntro?: string
  link?: string
  next: string[]
  learnMoreUrl?: string
}

const GENERIC_VERIFY_MESSAGE = /^verify your account(?: to continue)?\.?$/i

function blockedHeadline(reason: string, product: string): string {
  if (/^(?:WORKSPACE_)?TOS_VIOLATION/.test(reason)) {
    return `Google has disabled ${product} on this account for a Terms of Service violation (${reason}).`
  }
  if (reason === 'ORG_RESTRICTION_VIOLATION') {
    return `This account's organization does not allow ${product} (${reason}).`
  }
  if (reason.endsWith('_SUSPENDED')) {
    return `Google has suspended this account's access to ${product} (${reason}).`
  }
  if (reason.endsWith('_DISABLED')) {
    return `Google has disabled this account's access to ${product} (${reason}).`
  }
  return `Google has refused this account for ${product} (${reason}).`
}

/** The parts of a notice, for callers that lay them out themselves. */
export function describeGoogleAccountNotice(
  notice: GoogleAccountNotice,
  context: GoogleAccountNoticeContext,
): GoogleAccountNoticeText {
  if (notice.kind === 'validation-required') {
    const headline = `Google needs you to verify this Google account before ${context.product} can use it.`
    const googleSaid = notice.message && !GENERIC_VERIFY_MESSAGE.test(notice.message)
      ? notice.message
      : undefined
    if (notice.link) {
      return {
        headline,
        googleSaid,
        linkIntro: 'Open this link in a browser, sign in with the same account and finish Google\'s check:',
        link: notice.link,
        next: [context.atLogin ? 'Then send a message as usual.' : 'Then send your message again.'],
        learnMoreUrl: notice.learnMoreUrl,
      }
    }
    const howToGetLink = context.atLogin
      ? ['Send a message: if Google refuses it, Tau shows the link from that reply.']
      : context.recheckCommand
        ? [`Run \`${context.recheckCommand}\`: Tau checks the account again and shows the link when Google sends one.`]
        : []
    return {
      headline,
      googleSaid,
      next: ['Google did not include the verification link in this reply.', ...howToGetLink],
      learnMoreUrl: notice.learnMoreUrl,
    }
  }

  const label = notice.appealLinkText ? ` ("${notice.appealLinkText}")` : ''
  return {
    headline: blockedHeadline(notice.reason, context.product),
    googleSaid: notice.message,
    linkIntro: notice.appealUrl ? `To ask Google to restore access, use its appeal form${label}:` : undefined,
    link: notice.appealUrl,
    next: [
      'Signing in again will not lift this.',
      ...(context.suggestApiKeys
        ? ['Officially supported ways to keep working in Tau: a Gemini API key (GEMINI_API_KEY) or an Anthropic API key (ANTHROPIC_API_KEY).']
        : []),
    ],
  }
}

/** The notice as plain text, the link on a line of its own. */
export function formatGoogleAccountNotice(
  notice: GoogleAccountNotice,
  context: GoogleAccountNoticeContext,
): string {
  const text = describeGoogleAccountNotice(notice, context)
  const lines = [text.headline]
  if (text.googleSaid) lines.push(`Google said: ${text.googleSaid}`)
  if (text.link) lines.push('', text.linkIntro ?? 'Link from Google:', `  ${text.link}`)
  if (text.next.length > 0) lines.push('', ...text.next)
  if (text.learnMoreUrl) lines.push('', `Learn more: ${text.learnMoreUrl}`)
  return lines.join('\n')
}

/**
 * Thrown by Code Assist setup when Google refuses the account, so a request
 * that fails there gets the same notice as one Google refused, and the login
 * check can show it.
 */
export class GoogleAccountActionError extends Error {
  readonly status = 403
  readonly kind: GoogleAccountNotice['kind']
  readonly googleAccountNotice: GoogleAccountNotice

  constructor(notice: GoogleAccountNotice, context: GoogleAccountNoticeContext) {
    super(formatGoogleAccountNotice(notice, context))
    this.name = 'GoogleAccountActionError'
    this.kind = notice.kind
    this.googleAccountNotice = notice
  }
}

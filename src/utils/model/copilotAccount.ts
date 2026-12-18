import { getStoredCopilotPlanInfo } from '../../services/api/auth/oauth_services.js'

export interface CopilotErrorPayload {
  message?: string
  code?: string
  param?: string
  type?: string
}

const COPILOT_FREE_SKUS = new Set([
  'free_limited_copilot',
])

// Copilot Free (and Student) reach models only through auto selection, per
// GitHub's plans page, so a picked model is refused. Over Tau's Chat
// Completions route only the base GPT-4.1 answers there: on 2026-12-18
// claude-haiku-4.5, kimi-k3-base, kimi-k3-copilot and claude-sonnet-5.5
// answered model_not_supported on a Free account although its listing showed
// them, and gpt-5-mini answered model_deprecated.
const COPILOT_FREE_ALLOWED_MODELS = new Set([
  'gpt-4.1',
])

/** The models Copilot's last /models listing offered this account, in order. */
let listedPickerModels: readonly string[] = []

/** Record what the picker shows from Copilot's live listing (copilot.ts). */
export function rememberCopilotPickerModels(ids: readonly string[]): void {
  listedPickerModels = ids
}

export function isCopilotFreePlan(): boolean {
  const sku = getStoredCopilotPlanInfo()?.sku?.toLowerCase()
  if (!sku) return false
  return COPILOT_FREE_SKUS.has(sku) || sku.includes('free')
}

export function isCopilotModelAllowedForCurrentPlan(model: string): boolean {
  if (!isCopilotFreePlan()) return true
  return COPILOT_FREE_ALLOWED_MODELS.has(model.trim().toLowerCase())
}

/**
 * Models to suggest instead of one Copilot refused: on Free the ones that
 * answer there; otherwise what the account's last listing offered, GPT-4.1
 * (the base model) first, else GPT-4.1 alone. Never the refused model itself.
 */
export function getCopilotSuggestedModelsForCurrentPlan(exclude?: string): string[] {
  const refused = exclude?.trim().toLowerCase()
  const offered = isCopilotFreePlan()
    ? [...COPILOT_FREE_ALLOWED_MODELS]
    : listedPickerModels.length > 0
      ? [...listedPickerModels].sort((a, b) => Number(b === 'gpt-4.1') - Number(a === 'gpt-4.1'))
      : ['gpt-4.1']
  return offered.filter(id => id !== refused).slice(0, 3)
}

function suggestionSentence(exclude?: string): string | null {
  const suggestions = getCopilotSuggestedModelsForCurrentPlan(exclude)
  return suggestions.length > 0 ? suggestions.map(id => `'${id}'`).join(', ') : null
}

export function formatCopilotModelUnsupportedMessage(model: string): string {
  const planLabel = isCopilotFreePlan()
    ? 'your GitHub Copilot Free account'
    : 'your GitHub Copilot account'
  const suggestions = suggestionSentence(model)
  return (
    `Model '${model}' is not available on ${planLabel}. ` +
    (suggestions ? `Try ${suggestions} instead.` : 'Pick another model with /models.')
  )
}

export function formatCopilotQuotaExceededMessage(): string {
  const suggestions = suggestionSentence()
  return (
    'GitHub Copilot rejected this request because the current account has no ' +
    `quota left for this model. ${suggestions ? `Try ${suggestions} or check` : 'Check'} GitHub Copilot usage/billing.`
  )
}

export function parseCopilotErrorPayload(raw: unknown): CopilotErrorPayload | null {
  if (!raw) return null

  if (typeof raw === 'string') {
    try {
      return parseCopilotErrorPayload(JSON.parse(raw))
    } catch {
      const lowered = raw.toLowerCase()
      if (
        lowered.includes('model_not_supported')
        || lowered.includes('requested model is not supported')
      ) {
        return { code: 'model_not_supported', message: raw }
      }
      if (lowered.includes('model_deprecated') || lowered.includes('has been deprecated and is no longer available')) {
        return { code: 'model_deprecated', message: raw }
      }
      if (lowered.includes('quota_exceeded') || lowered.includes('you have no quota')) {
        return { code: 'quota_exceeded', message: raw }
      }
      return null
    }
  }

  if (typeof raw !== 'object') return null

  const record = raw as Record<string, unknown>
  const nested = (
    record.error && typeof record.error === 'object'
      ? record.error as Record<string, unknown>
      : record
  )

  return {
    message: typeof nested.message === 'string' ? nested.message : undefined,
    code: typeof nested.code === 'string' ? nested.code : undefined,
    param: typeof nested.param === 'string' ? nested.param : undefined,
    type: typeof nested.type === 'string' ? nested.type : undefined,
  }
}

export function isCopilotModelUnsupportedError(raw: unknown): boolean {
  const parsed = parseCopilotErrorPayload(raw)
  if (!parsed) return false
  // A retired model ("has been deprecated and is no longer available") is
  // the same dead end for the user as one the plan does not include.
  return (
    parsed.code === 'model_not_supported'
    || parsed.code === 'model_deprecated'
    || /requested model is not supported|has been deprecated and is no longer available/i.test(parsed.message ?? '')
  )
}

export function isCopilotQuotaExceededError(raw: unknown): boolean {
  const parsed = parseCopilotErrorPayload(raw)
  if (!parsed) return false
  return (
    parsed.code === 'quota_exceeded'
    || /you have no quota/i.test(parsed.message ?? '')
  )
}

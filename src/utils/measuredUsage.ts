import type { APIProvider } from './model/providerRegistry.js'

// These providers can publish content before the request's usage is measured.
// Keep this display policy explicit; other providers retain their existing policy.
const KEEP_LAST_MEASURED_USAGE_PROVIDERS = new Set<APIProvider>([
  'openai', 'openrouter', 'opencode', 'opencodego', 'mistral',
  'commandcode', 'deepseek', 'glm', 'moonshot', 'minimax', 'alibaba', 'groq', 'nim',
  'xai', 'meta', 'mimo', 'lxd', 'fireworks', 'together', 'cloudflare', 'vercel', 'requesty',
  'modelrouter', 'agentrouter', 'ollama', 'lmstudio', 'cline', 'clinepass',
  'copilot', 'cursor', 'iflow', 'kilocode', 'kiro',
])

/**
 * Whether a zero prompt count in this provider's newest reply only means "not
 * measured yet". What shows the context size then keeps the last measured one.
 */
export function measuresUsageLast(provider: APIProvider): boolean {
  return KEEP_LAST_MEASURED_USAGE_PROVIDERS.has(provider)
}

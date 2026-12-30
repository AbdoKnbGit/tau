/**
 * Dependency-free provider registry.
 *
 * Keep provider enumeration here so routing/cache contract tests can cover
 * every provider without importing configuration, credentials, or SDK state.
 */
export const API_PROVIDERS = [
  'firstParty', 'bedrock', 'vertex', 'foundry',
  'openai', 'gemini', 'antigravity',
  'openrouter', 'agentrouter', 'modelrouter', 'vercel', 'requesty', 'opencode', 'opencodego', 'commandcode', 'lxd', 'mimo', 'fireworks', 'together', 'cloudflare', 'groq', 'mistral', 'nim', 'deepseek', 'glm', 'moonshot', 'minimax', 'alibaba', 'xai', 'meta', 'ollama', 'lmstudio',
  'cline', 'clinepass', 'copilot', 'cursor', 'iflow', 'kilocode', 'kiro',
] as const

export type APIProvider = (typeof API_PROVIDERS)[number]

/** Providers a user can sign in to and browse, from a list or by name. */
export const SELECTABLE_PROVIDERS: readonly APIProvider[] = [
  'firstParty', 'openai', 'commandcode', 'antigravity', 'openrouter', 'agentrouter', 'vercel', 'requesty', 'opencode', 'opencodego', 'lxd', 'mimo', 'fireworks', 'together', 'cloudflare', 'mistral', 'nim', 'deepseek', 'glm', 'moonshot', 'minimax', 'alibaba', 'xai', 'meta', 'ollama', 'lmstudio',
  'cline', 'clinepass', 'copilot', 'kilocode', 'kiro',
]

/**
 * What the provider lists in /login, /provider and /models show. Kiro is left
 * out of the lists only: `/login kiro` still works, and anyone already on it
 * keeps its models in /model and can sign out in /logout.
 */
export const LISTED_PROVIDERS: readonly APIProvider[] =
  SELECTABLE_PROVIDERS.filter(provider => provider !== 'kiro')

/**
 * Where Tau finds the Ollama app: an address the environment gives
 * (OLLAMA_BASE_URL, or OLLAMA_HOST for the model list), else the one
 * /provider -> Ollama -> Set URL saved, else this machine. Each caller keeps
 * the environment precedence it always had; the saved address is what this
 * module adds, so it reaches every new session and not only the one that set
 * it.
 */

import { loadProviderKey } from '../../services/api/auth/api_key_manager.js'

/** The provider-keys.json entry /provider -> Ollama -> Set URL saves the address under. */
export const OLLAMA_BASE_URL_KEY = 'ollama_base_url'

/**
 * Ollama's own API root (`/api/tags`, `/api/chat`), from a full URL or a
 * host:port, with or without a trailing `/v1`.
 */
export function ollamaServerRoot(raw: string): string {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  return withScheme.replace(/\/+$/, '').replace(/\/v1$/i, '')
}

/** The address /provider -> Ollama -> Set URL saved, or undefined. */
export function savedOllamaAddress(): string | undefined {
  try {
    const saved = loadProviderKey(OLLAMA_BASE_URL_KEY)?.trim()
    return saved ? saved : undefined
  } catch {
    return undefined
  }
}

/** The saved address as the OpenAI-compatible base Tau's lane expects (`.../v1`), or undefined. */
export function savedOllamaApiBaseUrl(): string | undefined {
  const saved = savedOllamaAddress()
  return saved ? `${ollamaServerRoot(saved)}/v1` : undefined
}

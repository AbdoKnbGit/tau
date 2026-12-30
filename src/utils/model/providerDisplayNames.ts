import { getCursorModelDisplayName } from '../../lanes/cursor/catalog.js'
import { getAntigravityModelDisplayName } from '../../services/api/providers/gemini_code_assist.js'
import { getCommandCodeModelDisplayName } from './commandCodeThinking.js'
import { getClinePassModelDisplayName } from './clinePassCatalog.js'
import type { APIProvider } from './providers.js'

export function getProviderModelDisplayName(
  provider: APIProvider,
  modelId: string,
): string | null {
  switch (provider) {
    case 'firstParty':
      return getAnthropicModelDisplayName(modelId)
    case 'cursor':
      return getCursorModelDisplayName(modelId)
    case 'antigravity':
      return getAntigravityModelDisplayName(modelId)
    case 'commandcode':
      return getCommandCodeModelDisplayName(modelId)
    case 'clinepass':
      return getClinePassModelDisplayName(modelId)
    default:
      return null
  }
}

function getAnthropicModelDisplayName(modelId: string): string | null {
  const baseModelId = modelId.split('::effort=')[0]?.toLowerCase()
  switch (baseModelId) {
    case 'claude-fable-5-2':
      return 'Claude Fable 5.2'
    case 'claude-fable-5-1':
      return 'Claude Fable 5.1'
    case 'claude-fable-5':
      return 'Claude Fable 5'
    case 'claude-opus-5-6':
      return 'Claude Opus 5.6'
    case 'claude-opus-5-5':
      return 'Claude Opus 5.5'
    case 'claude-opus-5':
      return 'Claude Opus 5'
    case 'claude-opus-4-8':
      return 'Claude Opus 4.8'
    case 'claude-opus-4-7':
      return 'Claude Opus 4.7'
    case 'claude-opus-4-6':
      return 'Claude Opus 4.6'
    case 'claude-sonnet-5-6':
      return 'Claude Sonnet 5.6'
    case 'claude-sonnet-5-5':
      return 'Claude Sonnet 5.5'
    case 'claude-sonnet-5':
      return 'Claude Sonnet 5'
    case 'claude-sonnet-4-6':
      return 'Claude Sonnet 4.6'
    case 'claude-haiku-5-5':
      return 'Claude Haiku 5.5'
    case 'claude-haiku-4-5':
    case 'claude-haiku-4-5-20251001':
      return 'Claude Haiku 4.5'
    default:
      return null
  }
}

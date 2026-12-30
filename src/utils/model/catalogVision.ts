/**
 * What a provider's model catalogs say about image input.
 *
 * The vision decision (lanes/shared/vision_capability.ts) asks this before it
 * borrows another provider's evidence. Every answer is data the catalogs
 * already carry: the provider's own catalog (its live /models fields folded
 * in, or the bundled snapshot that stands in until those load), then the
 * models.dev row for the same host. Undefined means nothing describes the
 * model, which is not evidence that it is blind.
 */

import { lookupCatalogImageInput, lookupCatalogImageInputAnyHost } from '../modelPricingCatalog.js'
import { getAlibabaModelMeta } from './alibabaCatalog.js'
import { commandCodeRegistryImageInput } from './commandCodeRegistry.js'
import { getDirectModelMeta, isDirectProvider } from './directProviderCatalog.js'
import { getFireworksModelMeta, qualifyFireworksId } from './fireworksCatalog.js'
import { getLxdModelMeta } from './lxdCatalog.js'
import { getMetaModelMeta } from './metaCatalog.js'
import { getMimoModelMeta } from './mimoCatalog.js'
import { nimCatalogImageInput } from './nim_catalog.js'
import { isOllamaCloudModel } from './localModelContext.js'
import { ollamaCloudImageInput } from './ollamaCloudCatalog.js'
import { getOpencodeModelMeta } from './opencodeModelsDevCatalog.js'
import { openAICatalogImageInput } from './openaiGptModels.js'
import { getTogetherModelMeta } from './togetherCatalog.js'
import { getXaiModelMeta } from './xaiCatalog.js'

/**
 * Providers whose own model list never states modality and whose models.dev
 * block covers only part of what they serve, so the other hosts' word is all
 * there is. A strong majority answers for them where one stale listing would
 * otherwise leave a vision model text-only (Kimi K2.6 on Cloudflare, Gemma 4
 * on NIM).
 */
const MAJORITY_VISION_PROVIDERS: ReadonlySet<string> = new Set(['nim', 'cloudflare'])

export function catalogImageInput(provider: string, model: string): boolean | undefined {
  return providerCatalogImageInput(provider, model)
    // Fireworks takes a bare name (`glm-5p3`) as well as the full path.
    ?? lookupCatalogImageInput(provider, provider === 'fireworks' ? [model, qualifyFireworksId(model)] : [model])
    // Fireworks rows models.dev does not describe (Nexus Auto, on-demand-only
    // models): what Fireworks' model page states.
    ?? (provider === 'fireworks' ? getFireworksModelMeta(model)?.imageInput : undefined)
    // A model this host does not describe yet, where every host that does
    // agrees: a new release reaches some hosts before others.
    ?? lookupCatalogImageInputAnyHost([model], { majority: MAJORITY_VISION_PROVIDERS.has(provider) })
}

function providerCatalogImageInput(provider: string, model: string): boolean | undefined {
  if (isDirectProvider(provider)) return getDirectModelMeta(provider, model)?.vision
  switch (provider) {
    case 'alibaba':
      return getAlibabaModelMeta(model)?.vision
    case 'commandcode':
      return commandCodeRegistryImageInput(model)
    case 'lxd':
      return getLxdModelMeta(model)?.vision
    case 'meta':
      return getMetaModelMeta(model)?.imageInput
    case 'mimo':
      return getMimoModelMeta(model)?.vision
    // What NIM's own deployment did with an image, where it was checked:
    // NVIDIA serves some models with less than their other hosts.
    case 'nim':
      return nimCatalogImageInput(model)
    // What Ollama states for a cloud model, under the name ollama.com serves
    // it as; a model on the user's machine keeps the lookups below.
    case 'ollama':
      return isOllamaCloudModel(model) ? ollamaCloudImageInput(model) : undefined
    case 'openai':
      return openAICatalogImageInput(model)
    case 'opencode':
    case 'opencodego':
      return getOpencodeModelMeta(provider, model)?.imageInput
    case 'together': {
      const row = getTogetherModelMeta(model)
      return row && row.images.length > 0
    }
    case 'xai':
      return getXaiModelMeta(model)?.imageInput
    default:
      return undefined
  }
}

/**
 * The Together AI models Tau's picker lists, and what each one takes.
 *
 * Together's /v1/models answers with its whole registry, image, audio and
 * dedicated-only models included, so the picker keeps this list instead: the
 * serverless chat models that call tools
 * (https://docs.together.ai/docs/serverless/models, checked 2026-12-29).
 * Left out: the Spot twins of the DeepSeek rows (the table does not state tool
 * calling for the newest) and the Qwen rows Together removes on 2027-01-04.
 *
 * Windows, levels and image types are what the server itself did with them,
 * as models.dev's `togetherai` rows record it, so they hold before that
 * catalogue is downloaded. Prices are those of Together's own table. The
 * catalogue's row answers first; these fill in until it has been downloaded,
 * and for a model it does not list.
 */

import type { CompatEffort } from './compatEffort.js'

export interface TogetherModelEntry {
  id: string
  name: string
  /** Picker chips. `vision` is added for the rows that read images. */
  tags: readonly string[]
  /** The most a prompt may fill: Step 5 and Hy4 cap it below their window. */
  contextWindow: number
  /** Dollars per million tokens: input, cached input, output. */
  price: readonly [number, number, number]
  /** The thinking levels the model tells apart. Empty: it takes none. */
  efforts: readonly CompatEffort[]
  /** Thinking goes off and on through `reasoning.enabled`, not a level. */
  toggle?: true
  /** Thinks on every turn and takes no level. */
  alwaysThinks?: true
  /**
   * The image types it reads. Empty: pictures reach it as text, also where
   * nobody has seen Together's copy read one (MiniMax M3.1 Flash, Muse Glimmer).
   */
  images: readonly string[]
}

const PNG_JPEG: readonly string[] = ['image/png', 'image/jpeg']
const EVERY_IMAGE_TYPE: readonly string[] = [...PNG_JPEG, 'image/gif', 'image/webp']
const NO_IMAGES: readonly string[] = []

const DEEPSEEK_EFFORTS: readonly CompatEffort[] = ['none', 'low', 'high', 'max']
/** GLM 5.3 renders any other value as max, and its thinking cannot be turned off. */
const GLM_53_EFFORTS: readonly CompatEffort[] = ['low', 'high', 'max']

export const TOGETHER_MODELS: readonly TogetherModelEntry[] = [
  { id: 'moonshotai/Kimi-K3.1-Pro', name: 'Kimi K3.1 Pro', tags: ['tools', 'recommended'], contextWindow: 1_048_576, price: [2, 0.2, 10], efforts: ['none', 'low', 'medium', 'high', 'max'], images: EVERY_IMAGE_TYPE },
  { id: 'moonshotai/Kimi-K3', name: 'Kimi K3', tags: ['tools'], contextWindow: 1_048_576, price: [3, 0.3, 15], efforts: ['none', 'low', 'high', 'max'], images: EVERY_IMAGE_TYPE },
  { id: 'zai-org/GLM-5.3', name: 'GLM 5.3', tags: ['tools', 'recommended'], contextWindow: 1_048_575, price: [1.26, 0.234, 3.96], efforts: GLM_53_EFFORTS, images: NO_IMAGES },
  // Answers a GIF with "Unsupported Media Type".
  { id: 'zai-org/GLM-5.3-Flash', name: 'GLM 5.3 Flash', tags: ['tools', 'fast'], contextWindow: 1_048_575, price: [0.15, 0.03, 0.5], efforts: GLM_53_EFFORTS, images: [...PNG_JPEG, 'image/webp'] },
  { id: 'zai-org/GLM-5.2', name: 'GLM 5.2', tags: ['tools'], contextWindow: 1_048_575, price: [1.4, 0.26, 4.4], efforts: ['none', 'high', 'max'], toggle: true, images: NO_IMAGES },
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', name: 'DeepSeek V4.1 Flash 1214', tags: ['tools', 'fast'], contextWindow: 1_048_576, price: [0.24, 0.0048, 0.96], efforts: DEEPSEEK_EFFORTS, images: EVERY_IMAGE_TYPE },
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214-fast', name: 'DeepSeek V4.1 Flash 1214 Fast', tags: ['tools', 'fast'], contextWindow: 1_048_576, price: [0.48, 0.0096, 1.92], efforts: DEEPSEEK_EFFORTS, images: EVERY_IMAGE_TYPE },
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash 1017', tags: ['tools', 'fast'], contextWindow: 1_048_576, price: [0.3, 0.006, 1.2], efforts: DEEPSEEK_EFFORTS, images: EVERY_IMAGE_TYPE },
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017-fast', name: 'DeepSeek V4.1 Flash 1017 Fast', tags: ['tools', 'fast'], contextWindow: 1_048_576, price: [0.6, 0.012, 2.4], efforts: DEEPSEEK_EFFORTS, images: EVERY_IMAGE_TYPE },
  { id: 'deepseek-ai/DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', tags: ['tools', 'fast'], contextWindow: 1_048_576, price: [0.3, 0.006, 1.2], efforts: DEEPSEEK_EFFORTS, images: EVERY_IMAGE_TYPE },
  { id: 'MiniMaxAI/MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', tags: ['tools', 'fast'], contextWindow: 1_048_576, price: [0.15, 0.015, 0.6], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: NO_IMAGES },
  { id: 'meta-models/Muse-Spark-Open-816B-A42B', name: 'Muse Spark Open 816B', tags: ['tools'], contextWindow: 1_048_576, price: [1.25, 0.15, 4.25], efforts: ['none', 'low', 'medium', 'high', 'xhigh'], images: EVERY_IMAGE_TYPE },
  { id: 'meta-models/Muse-Glimmer-30B', name: 'Muse Glimmer 30B', tags: ['tools', 'fast'], contextWindow: 131_072, price: [0.35, 0.04, 1.5], efforts: ['low', 'medium', 'high', 'xhigh'], images: NO_IMAGES },
  { id: 'stepfun-ai/Step-5', name: 'Step 5', tags: ['tools'], contextWindow: 1_000_000, price: [1, 0.1, 2.7], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: PNG_JPEG },
  { id: 'tencent/Hy4', name: 'Hy4', tags: ['tools'], contextWindow: 983_040, price: [0.834, 0.042, 2.501], efforts: ['none', 'high'], images: PNG_JPEG },
  { id: 'thinkingmachines/Inkling-2-Small', name: 'Inkling 2 Small', tags: ['tools'], contextWindow: 1_048_576, price: [0.3, 0.03, 1], efforts: ['minimal', 'low', 'medium', 'high', 'max'], images: PNG_JPEG },
  // A WebP picture came back with an empty answer.
  { id: 'nvidia/NVIDIA-Nemotron-3.5-Super-VL', name: 'Nemotron 3.5 Super VL', tags: ['tools'], contextWindow: 262_144, price: [0.15, 0.02, 0.5], efforts: ['none', 'on'], toggle: true, images: [...PNG_JPEG, 'image/gif'] },
  { id: 'elorian-labs/glimpse-1.0', name: 'Glimpse 1.0', tags: ['tools'], contextWindow: 262_144, price: [0.6, 0.06, 3], efforts: ['none', 'low', 'medium', 'xhigh'], images: PNG_JPEG },
  { id: 'Qwen/Qwen3.5-9B', name: 'Qwen3.5 9B', tags: ['tools', 'fast'], contextWindow: 262_144, price: [0.17, 0.17, 0.25], efforts: ['none', 'on'], toggle: true, images: EVERY_IMAGE_TYPE },
  { id: 'ricursive-ai/Ripple-65B-Preview', name: 'Ripple 65B Preview', tags: ['tools'], contextWindow: 131_072, price: [0.2, 0.02, 0.6], efforts: [], alwaysThinks: true, images: NO_IMAGES },
  { id: 'Prism-ML/Ternary-Bonsai-27B', name: 'Ternary Bonsai 27B', tags: ['tools', 'free'], contextWindow: 262_144, price: [0, 0, 0], efforts: [], images: NO_IMAGES },
]

/** The listed row for a model id, in any letter case. */
export function getTogetherModelMeta(model: string): TogetherModelEntry | undefined {
  const id = model.trim().toLowerCase()
  return TOGETHER_MODELS.find(entry => entry.id.toLowerCase() === id)
}

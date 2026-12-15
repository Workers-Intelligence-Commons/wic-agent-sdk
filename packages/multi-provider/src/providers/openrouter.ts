// OpenRouter, through Chat Completions, with an API key. Its OAuth sign-in with PKCE ends in an API
// key, which the application obtains and gives like any other.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { isObject } from '../apis/api.ts'
import { levelsOf } from '../catalog.ts'
import type { Compat, ModelInfo, Provider } from '../types.ts'

const BASE = 'https://openrouter.ai/api/v1'

/** OpenRouter streams reasoning in `reasoning` and takes the level as `reasoning.effort`. */
const COMPAT: Compat = { reasoningField: 'reasoning', effortParam: 'reasoning' }

/** Anthropic's models cache only up to blocks marked as their own API marks them. */
const compatOf = (id: string): Compat =>
  id.startsWith('anthropic/') ? { ...COMPAT, cacheControl: true } : COMPAT

const model = (
  id: string,
  contextSize: number,
  reasoningLevels: ReasoningLevel[],
  [input, output, cacheRead, cacheWrite]: [number, number, number, number],
): ModelInfo => ({
  id,
  api: 'chat-completions',
  contextSize,
  reasoningLevels,
  prices: { input, output, cacheRead, cacheWrite },
  compat: compatOf(id),
})

/** OpenRouter gives prices in USD per token, as text. */
const perMillion = (value: unknown) =>
  typeof value === 'string' && value !== '' ? Number(value) * 1_000_000 : undefined

/**
 * OpenRouter's list (https://openrouter.ai/api/v1/models, read 2026-12-14): `{ data: [{ id, name,
 * context_length, pricing, reasoning: { supported_efforts } }] }`.
 */
export function readOpenRouterList(body: unknown): ModelInfo[] {
  const data = (body as { data?: unknown }).data
  return (Array.isArray(data) ? data : []).flatMap((m) => {
    if (!isObject(m) || typeof m.id !== 'string') return []
    const pricing = isObject(m.pricing) ? m.pricing : {}
    const reasoning = isObject(m.reasoning) ? m.reasoning : {}
    const input = perMillion(pricing.prompt)
    const output = perMillion(pricing.completion)
    return [
      {
        id: m.id,
        ...(typeof m.name === 'string' ? { name: m.name } : {}),
        api: 'chat-completions' as const,
        ...(typeof m.context_length === 'number' ? { contextSize: m.context_length } : {}),
        reasoningLevels: levelsOf(
          Array.isArray(reasoning.supported_efforts) ? reasoning.supported_efforts : [],
        ),
        ...(input !== undefined && output !== undefined
          ? {
              prices: {
                input,
                output,
                cacheRead: perMillion(pricing.input_cache_read) ?? input,
                cacheWrite: perMillion(pricing.input_cache_write) ?? input,
              },
            }
          : {}),
        compat: compatOf(m.id),
      },
    ]
  })
}

const EFFORTS: ReasoningLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

export const openrouter: Provider = {
  id: 'openrouter',
  name: 'OpenRouter',
  endpoints: { 'chat-completions': BASE },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://openrouter.ai/docs/use-cases/oauth-pkce',
        read: '2026-12-14',
        quote: 'Use OAuth to let your users bring their own OpenRouter API key to your app.',
      },
    },
  ],
  // A few models, priced by hand; the listing gives every other with its prices. When no cache
  // write price is listed, a write costs as much as any input token.
  pricing: { url: 'https://openrouter.ai/api/v1/models', read: '2026-12-14' },
  models: [
    model('anthropic/claude-opus-5.5', 1_000_000, EFFORTS, [4, 20, 0.2, 5]),
    model('anthropic/claude-sonnet-5.5', 1_000_000, EFFORTS, [2, 10, 0.1, 2.5]),
    model('openai/gpt-6.2-sol', 1_050_000, EFFORTS, [2, 10, 0.1, 2.5]),
    model('google/gemini-4-carbon', 1_048_576, ['low', 'medium', 'high'], [4, 20, 0.2, 0.375]),
    model('x-ai/grok-4.7', 500_000, ['low', 'medium', 'high', 'xhigh'], [2, 6, 0.5, 2]),
    model('z-ai/glm-5.4', 1_048_576, ['low', 'high', 'max'], [1.4, 4.4, 0.26, 1.4]),
    model(
      'moonshotai/kimi-k3',
      1_048_576,
      ['off', 'low', 'high', 'max'],
      [0.192, 15.9, 0.182, 0.192],
    ),
  ],
  modelList: { url: `${BASE}/models`, read: readOpenRouterList },
  // Measured on 2026-12-14: this address answers 401 without a key; the model list needs none.
  check: `${BASE}/key`,
}

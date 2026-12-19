// Mistral, through its stateless Responses API, with an API key. The usage a paid plan includes for
// the API is spent with the same key; the one it includes for Vibe is only for Mistral's products.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { isObject } from '../apis/api.ts'
import type { Compat, ModelInfo, Provider } from '../types.ts'

const BASE = 'https://api.mistral.ai/v1'

/** https://docs.mistral.ai/openapi.yaml, read 2026-12-19, gives the shape of each input item. */
const COMPAT: Compat = { plainItems: true }

const model = (
  id: string,
  name: string,
  contextSize: number,
  reasoningLevels: ReasoningLevel[],
  [input, output, cacheRead]: [number, number, number],
): ModelInfo => ({
  id,
  name,
  api: 'responses',
  contextSize,
  reasoningLevels,
  // Mistral charges nothing more for a token written to its cache than for any input token.
  prices: { input, output, cacheRead, cacheWrite: input },
  compat: COMPAT,
})

// Prices: https://docs.mistral.ai/inference/pricing. Reasoning levels:
// https://docs.mistral.ai/inference/conversations/reasoning, which names none for the models that
// have an empty list here, so they reason at their own default. All read 2026-12-19.
const MODELS: readonly ModelInfo[] = [
  model(
    'mistral-large-4',
    'Mistral Large 4',
    1_000_000,
    ['low', 'medium', 'high'],
    [0.7, 2.1, 0.07],
  ),
  model('mistral-5-flash', 'Mistral 5 Flash', 1_000_000, [], [0.21, 0.6, 0.025]),
  model('mistral-5-nano', 'Mistral 5 Nano', 1_000_000, [], [0.105, 0.3, 0.0125]),
  // The page lists no cache price for this one, and a cached token then costs 10% of an input one
  // (https://docs.mistral.ai/inference/conversations/advanced/prompt-caching, read 2026-12-19).
  model('mistral-small-2603', 'Mistral Small 4', 256_000, ['off', 'high'], [0.15, 0.6, 0.015]),
  model('zai-glm-5-4', 'GLM-5.4', 1_000_000, [], [1.4, 4.4, 0.18]),
  model('zai-glm-5-3', 'GLM 5.3', 1_000_000, ['low', 'high', 'max'], [1.4, 4.4, 0.14]),
  model('zai-glm-5-3-flash', 'GLM 5.3 Flash', 1_000_000, ['low', 'high', 'max'], [0.15, 0.5, 0.03]),
  model('deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash', 1_000_000, [], [0.3, 1.2, 0.007]),
]

const DESCRIBED = new Set(MODELS.map((m) => m.id))

/**
 * Mistral's list (https://docs.mistral.ai/api/endpoint/models, read 2026-12-19): `{ data: [{ id,
 * aliases, max_context_length, capabilities }] }`. A model can come once per alias, so the entries
 * that share a name are one model, under the name the description gives it. Those that chat and
 * call tools are kept.
 */
function readMistralList(body: unknown): ModelInfo[] {
  const data = (body as { data?: unknown }).data
  const models: { names: Set<string>; contextSize: unknown }[] = []
  for (const m of Array.isArray(data) ? data : []) {
    if (!isObject(m) || typeof m.id !== 'string') continue
    const capabilities = isObject(m.capabilities) ? m.capabilities : {}
    if (capabilities.completion_chat !== true || capabilities.function_calling !== true) continue
    const aliases = Array.isArray(m.aliases) ? m.aliases : []
    const names = [m.id, ...aliases.filter((a): a is string => typeof a === 'string')]
    const same = models.find((other) => names.some((n) => other.names.has(n)))
    if (same) for (const name of names) same.names.add(name)
    else models.push({ names: new Set(names), contextSize: m.max_context_length })
  }
  return models.flatMap(({ names, contextSize }) => {
    const [first] = names
    const id = [...names].find((n) => DESCRIBED.has(n)) ?? first
    if (id === undefined) return []
    return [
      {
        id,
        api: 'responses' as const,
        ...(typeof contextSize === 'number' ? { contextSize } : {}),
        reasoningLevels: [],
        compat: COMPAT,
      },
    ]
  })
}

export const mistral: Provider = {
  id: 'mistral',
  name: 'Mistral',
  endpoints: { responses: BASE },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://legal.mistral.ai/terms/commercial-terms-of-service',
        read: '2026-12-19',
        quote:
          '“Customer Offering” means Customer’s own products and services that it makes available to third parties which involve use of the Mistral AI Products.',
      },
      // The same key on every request of a conversation is how Mistral finds its cached prefix
      // (https://docs.mistral.ai/inference/conversations/advanced/prompt-caching, read 2026-12-19).
      // Its API has no `include`: the reasoning comes in plain text.
      hook: ({ context, body }) => ({
        body: {
          ...Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'include')),
          prompt_cache_key: context.conversationId,
        },
      }),
    },
  ],
  pricing: { url: 'https://docs.mistral.ai/inference/pricing', read: '2026-12-19' },
  models: MODELS,
  modelList: { url: `${BASE}/models`, read: readMistralList },
  check: `${BASE}/models`,
}

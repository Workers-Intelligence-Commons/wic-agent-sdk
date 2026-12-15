// xAI, through the Responses API, which xAI calls its primary interface, with an API key.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { isObject } from '../apis/api.ts'
import { levelsOf } from '../catalog.ts'
import type { ModelInfo, Provider } from '../types.ts'

const BASE = 'https://api.x.ai/v1'

const model = (
  id: string,
  contextSize: number,
  reasoningLevels: ReasoningLevel[],
  prices: { input: number; cacheRead: number; output: number },
): ModelInfo => ({
  id,
  name: id,
  api: 'responses',
  contextSize,
  reasoningLevels,
  // xAI charges nothing more for a token written to its cache than for any input token.
  prices: { ...prices, cacheWrite: prices.input },
})

/** xAI gives its prices in US cents per 100 million tokens. */
const perMillion = (cents: unknown) => (typeof cents === 'number' ? cents / 10_000 : undefined)

/**
 * xAI's list (https://docs.grok.com/developers/rest-api-reference/inference/models.md, read
 * 2026-12-14): `{ data: [{ id, context_length, prompt_text_token_price, … }] }`.
 */
function readXaiList(body: unknown): ModelInfo[] {
  const data = (body as { data?: unknown }).data
  return (Array.isArray(data) ? data : []).flatMap((m) => {
    if (!isObject(m) || typeof m.id !== 'string') return []
    const input = perMillion(m.prompt_text_token_price)
    const output = perMillion(m.completion_text_token_price)
    const cacheRead = perMillion(m.cached_prompt_text_token_price)
    const capabilities = isObject(m.capabilities) ? m.capabilities : {}
    return [
      {
        id: m.id,
        api: 'responses' as const,
        ...(typeof m.context_length === 'number' ? { contextSize: m.context_length } : {}),
        reasoningLevels: levelsOf(
          Array.isArray(capabilities.reasoning_effort) ? capabilities.reasoning_effort : [],
        ),
        ...(input !== undefined && output !== undefined
          ? { prices: { input, output, cacheRead: cacheRead ?? input, cacheWrite: input } }
          : {}),
      },
    ]
  })
}

export const xai: Provider = {
  id: 'xai',
  name: 'xAI',
  endpoints: { responses: BASE },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://x.ai/legal/terms-of-service-enterprise',
        read: '2026-12-14',
        // The page refused automated reading (HTTP 403) on that day. The sentence below is its
        // opening, as a search engine quoted it; the grant itself, a limited right to use the APIs
        // to build integrations with the customer's own products and offer them to its end users,
        // was seen only in a search summary of the version of December 2024.
        quote:
          'These Terms of Service - Enterprise (this "Agreement") are entered into between SpaceX Super Intelligence LLC ("SpaceXSI") and the business customer of SpaceXSI for SpaceXSI business services.',
      },
    },
  ],
  pricing: { url: 'https://docs.grok.com/docs/models', read: '2026-12-14' },
  // Efforts: https://docs.grok.com/developers/model-capabilities/text/reasoning, read 2026-12-14.
  // Prices are for prompts under 200K tokens; longer prompts cost about twice as much.
  models: [
    model('grok-4.7', 500_000, ['low', 'medium', 'high', 'xhigh'], {
      input: 2,
      cacheRead: 0.5,
      output: 6,
    }),
    model('grok-4.6', 500_000, ['low', 'medium', 'high', 'xhigh'], {
      input: 2,
      cacheRead: 0.5,
      output: 6,
    }),
    model('grok-4.5', 500_000, ['low', 'medium', 'high'], { input: 2, cacheRead: 0.3, output: 6 }),
    model('grok-4.3', 1_000_000, ['off', 'low', 'medium'], {
      input: 1.25,
      cacheRead: 0.2,
      output: 2.5,
    }),
  ],
  modelList: { url: `${BASE}/models`, read: readXaiList },
  check: `${BASE}/models`,
}

// OpenAI, through the Responses API, with an API key or with the user's ChatGPT plan.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { isObject } from '../apis/api.ts'
import { readIdList } from '../catalog.ts'
import type { ModelInfo, Provider } from '../types.ts'

const BASE = 'https://api.openai.com/v1'

/** Levels of the models that can also answer without reasoning. */
const WITH_OFF: ReasoningLevel[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
const REASONING_ONLY: ReasoningLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

const model = (
  id: string,
  name: string,
  reasoningLevels: ReasoningLevel[],
  input: number,
  cacheRead: number,
  output: number,
): ModelInfo => ({
  id,
  name,
  api: 'responses',
  contextSize: 1_050_000,
  maxOutput: 128_000,
  reasoningLevels,
  // OpenAI charges no more for a token written to its cache than for any input token.
  prices: { input, output, cacheRead, cacheWrite: input },
})

/**
 * Fields the ChatGPT plan route refuses
 * (https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations, read
 * 2026-12-14).
 */
const REFUSED_BY_PLAN = ['max_output_tokens', 'temperature', 'top_p', 'metadata', 'user']

/**
 * A list from the ChatGPT plan route names its models by `slug` and keeps those whose
 * `visibility` is `list` (https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference,
 * read 2026-12-14); a list of the API names them by `id`.
 */
function readOpenAiList(body: unknown): ModelInfo[] {
  const data = (body as { data?: unknown }).data
  if (!Array.isArray(data) || !data.some((m) => isObject(m) && 'slug' in m)) {
    return readIdList('responses')(body)
  }
  return data.flatMap((m) =>
    isObject(m) && typeof m.slug === 'string' && m.visibility === 'list'
      ? [
          {
            id: m.slug,
            ...(typeof m.display_name === 'string' ? { name: m.display_name } : {}),
            api: 'responses' as const,
            reasoningLevels: [],
          },
        ]
      : [],
  )
}

export const openai: Provider = {
  id: 'openai',
  name: 'OpenAI',
  endpoints: { responses: BASE },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://openai.com/policies/services-agreement/',
        read: '2026-12-14',
        quote:
          "This includes the right to use OpenAI's API to integrate the Services into Customer Applications",
      },
    },
    {
      // The application signs the person in with Sign in with ChatGPT, checks that the token grants
      // `chatgpt.tokens.use.direct`, refreshes it, and gives its access token as the credential.
      id: 'chatgpt-plan',
      name: 'ChatGPT plan',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://developers.openai.com/siwc/token-sharing-open-source',
        read: '2026-12-14',
        quote:
          'These docs explain ChatGPT plan usage for open-source and locally hosted apps. If you’re interested in offering it in a paid or remotely hosted app, complete the interest form',
      },
      condition: {
        id: 'open-source-where-its-user-is',
        text: 'An open-source application that runs where its user is, not a paid or remotely hosted one.',
      },
      // The route's own clients set no retries
      // (https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference, read
      // 2026-12-14): a plan's usage limit answers 429, which a retry would only spend again.
      retries: 0,
      // The Responses body already carries `store: false`, `stream: true` and no system message.
      hook: ({ body }) => ({
        body: Object.fromEntries(
          Object.entries(body).filter(([k]) => !REFUSED_BY_PLAN.includes(k)),
        ),
      }),
    },
  ],
  pricing: { url: 'https://developers.openai.com/api/docs/pricing', read: '2026-12-14' },
  // Context sizes and reasoning levels: https://developers.openai.com/api/docs/models, read
  // 2026-12-14. Prices are the standard tier's, for prompts up to 272K tokens.
  models: [
    model('gpt-6.3-astra', 'GPT-6.3 Astra', REASONING_ONLY, 8, 0.4, 40),
    model('gpt-6.2-sol', 'GPT-6.2 Sol', REASONING_ONLY, 2, 0.1, 10),
    model('gpt-6.1-terra', 'GPT-6.1 Terra', WITH_OFF, 1, 0.05, 5),
    model('gpt-6-luna', 'GPT-6 Luna', WITH_OFF, 0.1, 0.01, 0.5),
  ],
  modelList: { url: `${BASE}/models`, read: readOpenAiList },
  check: `${BASE}/models`,
}

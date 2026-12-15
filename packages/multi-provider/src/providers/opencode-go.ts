// OpenCode Go, a subscription to coding models, with its API key. Each model speaks its own API at
// its own address, and every request of a conversation carries the same session identifier.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

import { isObject } from '../apis/api.ts'
import { levelsOf } from '../catalog.ts'
import type { ApiName, ModelInfo, Provider } from '../types.ts'

const ROOT = 'https://opencode.ai/inference/go'

/** Names of the APIs in OpenCode Go's model list, in the order a model's own API is preferred. */
const GO_APIS: [string, ApiName][] = [
  ['chat-completions', 'chat-completions'],
  ['responses', 'responses'],
  ['messages', 'anthropic-messages'],
  ['generate-content', 'gemini'],
]

const goModel = (
  id: string,
  name: string,
  api: ApiName,
  contextSize: number,
  maxOutput: number,
  reasoningLevels: ReasoningLevel[],
  [input, output, cacheRead, cacheWrite]: [number, number, number, number],
): ModelInfo => ({
  id,
  name,
  api,
  contextSize,
  maxOutput,
  reasoningLevels,
  prices: { input, output, cacheRead, cacheWrite },
})

const price = (value: unknown): number | undefined => {
  if (typeof value === 'number') return value
  // A price per cache duration: the shortest one, listed first.
  if (isObject(value)) return Object.values(value).find((v): v is number => typeof v === 'number')
  return undefined
}

/**
 * OpenCode Go's list, public, which gives each model its APIs, the one it recommends, its limits,
 * its efforts and its prices counted against the plan's allowance. Only the text models are kept.
 */
export function readGoList(body: unknown): ModelInfo[] {
  const data = (body as { data?: unknown }).data
  return (Array.isArray(data) ? data : []).flatMap((m) => {
    if (!isObject(m) || m.type !== 'chat' || typeof m.id !== 'string') return []
    const apis = isObject(m.api) ? m.api : {}
    const named = GO_APIS.find(([go]) => go === m.recommended_api && go in apis)
    const api = (named ?? GO_APIS.find(([go]) => go in apis))?.[1]
    if (!api) return []
    const limit = isObject(m.limit) ? m.limit : {}
    const capabilities = isObject(m.capabilities) ? m.capabilities : {}
    const reasoning = isObject(capabilities.reasoning) ? capabilities.reasoning : {}
    const text = isObject(m.cost) && isObject(m.cost.text) ? m.cost.text : {}
    const input = isObject(text.input) ? text.input : {}
    const cache = isObject(input.cache) ? input.cache : {}
    const inPrice = price(input.price)
    const outPrice = isObject(text.output) ? price(text.output.price) : undefined
    return [
      {
        id: m.id,
        ...(typeof m.name === 'string' ? { name: m.name } : {}),
        api,
        ...(typeof limit.context === 'number' ? { contextSize: limit.context } : {}),
        ...(typeof limit.output === 'number' ? { maxOutput: limit.output } : {}),
        reasoningLevels: levelsOf(Array.isArray(reasoning.effort) ? reasoning.effort : []),
        ...(inPrice !== undefined && outPrice !== undefined
          ? {
              prices: {
                input: inPrice,
                output: outPrice,
                cacheRead: price(cache.read) ?? inPrice,
                cacheWrite: price(cache.write) ?? inPrice,
              },
            }
          : {}),
      },
    ]
  })
}

export const opencodeGo: Provider = {
  id: 'opencode-go',
  name: 'OpenCode Go',
  endpoints: {
    'chat-completions': `${ROOT}/openai/v1`,
    responses: `${ROOT}/openai/v1`,
    'anthropic-messages': `${ROOT}/anthropic/v1`,
    gemini: `${ROOT}/google/v1beta`,
  },
  ways: [
    {
      id: 'api-key',
      name: 'API key',
      credential: { type: 'bearer' },
      terms: {
        url: 'https://opencode.ai/docs/go.md',
        read: '2026-12-14',
        quote:
          'OpenCode Go is designed for OpenCode and other coding agents that produce similar types of requests.',
      },
      condition: {
        id: 'coding-agent',
        text: 'A coding agent that sends typical coding-agent traffic, identifies itself with its own user agent and sends a session identifier (https://opencode.ai/console/go, read 2026-12-14). Its terms (https://opencode.ai/legal/terms-of-service, in force since 2026-11-25) allow only the key holder’s own use.',
      },
      hook: ({ context }) => {
        // "Apps that don't send a session ID can't use Go models" (https://opencode.ai/console/go,
        // read 2026-12-14); the identifier stays the same for a whole conversation.
        if (!context.conversationId) return { refused: 'OpenCode Go needs a session identifier.' }
        return {
          headers: {
            'x-opencode-session': context.conversationId,
            ...(context.userAgent ? { 'user-agent': context.userAgent } : {}),
          },
        }
      },
    },
  ],
  // The prices count against the plan's allowance; on weekdays, from 01:00 to 04:00 and from 06:00
  // to 10:00 UTC, some models count twice.
  pricing: { url: 'https://opencode.ai/inference/go/v1/models', read: '2026-12-14' },
  models: [
    goModel(
      'deepseek-v4.1-flash',
      'DeepSeek V4.1 Flash 1214',
      'chat-completions',
      1000000,
      384000,
      ['low', 'high', 'max'],
      [0.15, 0.6, 0.003, 0.15],
    ),
    goModel(
      'deepseek-v4-pro',
      'DeepSeek V4 Pro',
      'chat-completions',
      1000000,
      384000,
      ['high', 'max'],
      [0.66, 1.98, 0.022, 0.66],
    ),
    goModel(
      'glm-5.3',
      'GLM-5.3',
      'chat-completions',
      1000000,
      131072,
      ['low', 'high', 'max'],
      [1.4, 4.4, 0.26, 1.4],
    ),
    goModel(
      'grok-4.7',
      'Grok 4.7',
      'responses',
      500000,
      500000,
      ['low', 'medium', 'high', 'xhigh'],
      [2, 6, 0.5, 2],
    ),
    goModel(
      'muse-spark-1.2-contributor',
      'Muse Spark 1.2 Contributor',
      'responses',
      1048576,
      131072,
      ['minimal', 'low', 'medium', 'high', 'xhigh'],
      [0.1, 0.2, 0.002, 0.1],
    ),
    goModel(
      'muse-spark-1.3-contributor',
      'Muse Spark 1.3 Contributor',
      'responses',
      1048576,
      131072,
      ['minimal', 'low', 'medium', 'high', 'xhigh'],
      [0.1, 0.2, 0.002, 0.1],
    ),
    goModel(
      'glm-5.3-flash',
      'GLM-5.3-Flash',
      'chat-completions',
      1000000,
      131072,
      ['low', 'high', 'max'],
      [0.15, 0.5, 0.03, 0.15],
    ),
    goModel(
      'gpt-5.6-luna',
      'GPT-5.6 Luna',
      'responses',
      1050000,
      128000,
      ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      [0.2, 1.2, 0.02, 0.25],
    ),
    goModel(
      'gpt-6-luna',
      'GPT-6 Luna',
      'responses',
      1050000,
      128000,
      ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      [0.1, 0.5, 0.01, 0.125],
    ),
    goModel(
      'claude-haiku-5-5',
      'Claude Haiku 5.5',
      'anthropic-messages',
      1000000,
      128000,
      ['low', 'medium', 'high', 'xhigh', 'max'],
      [0.1, 0.5, 0.01, 0.125],
    ),
    goModel('kimi-k3', 'Kimi K3', 'chat-completions', 1048576, 1048576, ['max'], [3, 15, 0.3, 3]),
    goModel(
      'mimo-v2.6-flash',
      'MiMo-V2.6-Flash',
      'chat-completions',
      1048576,
      131072,
      [],
      [0.14, 0.28, 0.0028, 0.14],
    ),
    goModel(
      'mimo-v2.6-pro',
      'MiMo-V2.6-Pro',
      'chat-completions',
      1048576,
      131072,
      [],
      [0.435, 0.87, 0.003625, 0.435],
    ),
    goModel(
      'minimax-m3',
      'MiniMax-M3',
      'anthropic-messages',
      1000000,
      131072,
      [],
      [0.3, 1.2, 0.06, 0.3],
    ),
    goModel(
      'minimax-m3.1-flash',
      'MiniMax M3.1 Flash',
      'chat-completions',
      1000000,
      524288,
      ['low', 'medium', 'high', 'xhigh', 'max'],
      [0.15, 0.6, 0.015, 0.15],
    ),
    goModel(
      'qwen3.8-max',
      'Qwen3.8 Max',
      'anthropic-messages',
      1000000,
      131072,
      ['low', 'medium', 'xhigh'],
      [2, 6, 0.25, 2.5],
    ),
    goModel(
      'qwen3.8-flash',
      'Qwen3.8 Flash',
      'anthropic-messages',
      1000000,
      131072,
      ['low', 'medium', 'xhigh'],
      [0.15, 0.47, 0.016, 0.2],
    ),
    goModel(
      'qwen3.7-plus',
      'Qwen3.7 Plus',
      'anthropic-messages',
      1000000,
      65536,
      [],
      [0.4, 1.6, 0.04, 0.5],
    ),
    goModel(
      'kimi-k3.1-pro',
      'Kimi K3.1 Pro',
      'chat-completions',
      1048576,
      1048576,
      ['low', 'high', 'max'],
      [2, 10, 0.2, 2],
    ),
    goModel(
      'iceman-contributor-free',
      'Iceman Contributor Free',
      'chat-completions',
      262144,
      131072,
      [],
      [0, 0, 0, 0],
    ),
    goModel(
      'gemini-4-argon',
      'Gemini 4 Argon',
      'gemini',
      1048576,
      65536,
      ['low', 'medium', 'high'],
      [4, 20, 0.2, 4],
    ),
    goModel(
      'hy4',
      'Hy4',
      'chat-completions',
      1048576,
      65536,
      ['off', 'high'],
      [0.834, 2.501, 0.042, 0.834],
    ),
    goModel(
      'qwen4-max',
      'Qwen4 Max',
      'anthropic-messages',
      1000000,
      262144,
      ['low', 'high', 'xhigh'],
      [1.5, 4.5, 0.075, 1.875],
    ),
    goModel(
      'longcat-2.5',
      'LongCat-2.5',
      'chat-completions',
      1000000,
      262144,
      [],
      [0.3, 1.2, 0.006, 0],
    ),
    goModel(
      'step-5',
      'Step 5',
      'chat-completions',
      1000000,
      65536,
      ['low', 'medium', 'high', 'xhigh', 'max'],
      [1, 2.7, 0.1, 1],
    ),
    goModel(
      'hy4-flash',
      'Hy4 flash',
      'chat-completions',
      1048576,
      65536,
      ['off', 'high'],
      [0.07, 0.281, 0.003, 0.07],
    ),
    goModel(
      'beam-contributor',
      'Beam Contributor',
      'chat-completions',
      1048576,
      131072,
      ['low', 'medium', 'high', 'xhigh', 'max'],
      [0, 0, 0, 0],
    ),
    goModel(
      'glm-5.4',
      'GLM-5.4',
      'chat-completions',
      1000000,
      131072,
      ['low', 'high', 'max'],
      [1.4, 4.4, 0.26, 1.4],
    ),
    goModel(
      'minimax-m4',
      'MiniMax M4',
      'chat-completions',
      1000000,
      262144,
      ['low', 'medium', 'high', 'xhigh', 'max'],
      [0.8, 3.1, 0.05, 0.8],
    ),
    goModel(
      'subq-savant-1.4-free',
      'SubQ Savant 1.4 Free',
      'responses',
      4194304,
      4194304,
      ['low', 'high', 'max'],
      [0, 0, 0, 0],
    ),
    goModel(
      'muse-ember-1.1-free',
      'Muse Ember 1.1 Free',
      'responses',
      1048576,
      270000,
      ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      [0, 0, 0, 0],
    ),
  ],
  modelList: { url: `${ROOT}/v1/models`, read: readGoList },
  // The model list is public, so the check reads the plan's usage, which needs the key.
  check: `${ROOT}/v1/usage`,
}

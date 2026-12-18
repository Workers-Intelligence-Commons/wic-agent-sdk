// The model port's conformance suite, played on recorded streams of each API, for every provider
// that speaks that API.

import { describe, test } from 'bun:test'

import { modelConformance, runSuite } from '@workers-intelligence-commons/testing'

import {
  type ApiName,
  genericProvider,
  multiProviderModel,
  PROVIDERS,
  type Provider,
} from '../src/index.ts'
import { FIXTURES } from './fixtures/streams.ts'
import { fakeFetch } from './support.ts'

/** Providers that report the tokens written to their cache, per API. */
const REPORTS_WRITES: Record<string, readonly ApiName[]> = {
  anthropic: ['anthropic-messages'],
  'opencode-go': ['anthropic-messages'],
  openrouter: ['chat-completions'],
  'open-responses': ['responses'],
}

const local: Provider[] = [
  genericProvider({
    id: 'open-responses',
    name: 'Open Responses server',
    baseUrl: 'http://serving.test/v1',
    api: 'responses',
    models: [
      { id: 'small', api: 'responses', contextSize: 32_000, reasoningLevels: ['off', 'high'] },
    ],
  }),
  genericProvider({
    id: 'llama',
    name: 'llama.cpp',
    baseUrl: 'http://100.80.210.91:8080/v1/',
    api: 'chat-completions',
    credential: { type: 'bearer' },
    models: [{ id: 'qwen', api: 'chat-completions', contextSize: 65_536, reasoningLevels: [] }],
  }),
]

for (const provider of [...PROVIDERS, ...local]) {
  const way = provider.ways[0]
  if (!way) continue
  // One model of each API the provider speaks.
  const byApi = new Map(provider.models.map((m) => [m.api, m]))
  for (const [api, model] of byApi) {
    const writes = REPORTS_WRITES[provider.id]?.includes(api) ?? false
    runSuite(
      modelConformance(
        `${provider.id} ${api} (${model.id})`,
        (scenario) => {
          const port = multiProviderModel({
            provider,
            way: way.id,
            model: model.id,
            credential: () => 'secret',
            fetch: fakeFetch([FIXTURES[api](scenario, writes)]).fetch,
            ...(way.condition ? { conditionsMet: [way.condition.id] } : {}),
            retryDelayMs: 1,
          })
          if ('_tag' in port) throw new Error(`refused: ${JSON.stringify(port)}`)
          return port
        },
        { reportsCacheWrites: writes },
      ),
      { describe, test },
    )
  }
}

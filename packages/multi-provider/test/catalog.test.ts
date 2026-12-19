import { describe, expect, test } from 'bun:test'
import { Effect, Exit } from 'effect'

import {
  anthropic,
  type CatalogOptions,
  checkCredential,
  CredentialRefused,
  genericProvider,
  google,
  listModels,
  mistral,
  openai,
  opencodeGo,
  openrouter,
  PROVIDERS,
  type Provider,
  xai,
} from '../src/index.ts'
import { fakeFetch, failureOf, headersOf } from './support.ts'

const options = (provider: Provider, fetch: typeof globalThis.fetch): CatalogOptions => {
  const way = provider.ways[0]!
  return {
    provider,
    way: way.id,
    credential: () => 'sk-secret',
    fetch,
    ...(way.condition ? { conditionsMet: [way.condition.id] } : {}),
  }
}

const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status })

/** A model as Mistral lists it. */
const card = (id: string, aliases: string[], function_calling = true) => ({
  id,
  aliases,
  max_context_length: 262_144,
  capabilities: { completion_chat: true, function_calling },
})

describe('checking a credential', () => {
  test('passes with one light call that carries the credential where the way puts it', async () => {
    const { fetch, calls } = fakeFetch([
      json({ data: [] }),
      json({ models: [] }),
      json({ usage: {} }),
    ])
    await Effect.runPromise(checkCredential(options(anthropic, fetch)))
    await Effect.runPromise(checkCredential(options(google, fetch)))
    await Effect.runPromise(checkCredential(options(opencodeGo, fetch)))
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.anthropic.com/v1/models?limit=1',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key=sk-secret',
      // Its model list needs no key, so the check reads the plan's usage.
      'https://opencode.ai/inference/go/v1/usage',
    ])
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'GET', 'GET'])
    expect(headersOf(calls[0]!).get('x-api-key')).toBe('sk-secret')
    expect(headersOf(calls[2]!).get('authorization')).toBe('Bearer sk-secret')
  })

  test('a refused credential is told apart from a provider that failed', async () => {
    const { fetch } = fakeFetch([
      json({ error: { message: 'Incorrect API key provided.', code: 'invalid_api_key' } }, 401),
      json({ error: { message: 'Overloaded' } }, 503),
    ])
    const refused = await Effect.runPromiseExit(checkCredential(options(openai, fetch)))
    expect(failureOf(refused)).toEqual(
      new CredentialRefused({
        status: 401,
        message: 'Incorrect API key provided.',
        code: 'invalid_api_key',
      }),
    )
    const failed = await Effect.runPromiseExit(checkCredential(options(openai, fetch)))
    expect(failureOf(failed)).toMatchObject({
      _tag: 'ProviderFailed',
      retryable: true,
      status: 503,
    })
  })

  test('a way whose condition is not declared met sends nothing', async () => {
    const { fetch, calls } = fakeFetch([])
    const exit = await Effect.runPromiseExit(
      checkCredential({ provider: opencodeGo, way: 'api-key', credential: () => 'k', fetch }),
    )
    expect(failureOf(exit)).toMatchObject({ _tag: 'WayRefused', condition: 'coding-agent' })
    expect(calls).toHaveLength(0)
  })
})

/** The models a provider lists for a list body, and the address asked. */
const list = async (provider: Provider, body: unknown) => {
  const { fetch, calls } = fakeFetch([json(body)])
  const exit = await Effect.runPromiseExit(listModels(options(provider, fetch)))
  if (!Exit.isSuccess(exit)) throw new Error(String(exit.cause))
  return { models: exit.value, url: calls[0]!.url }
}

describe('listing models', () => {
  test('a model the description knows keeps its prices; another comes as the list gives it', async () => {
    const { models, url } = await list(openai, {
      object: 'list',
      data: [
        { id: 'gpt-6.2-sol', object: 'model', created: 1797250000, owned_by: 'system' },
        { id: 'gpt-7-preview', object: 'model', created: 1797250000, owned_by: 'system' },
      ],
    })
    expect(url).toBe('https://api.openai.com/v1/models')
    expect(models[0]).toEqual(openai.models.find((m) => m.id === 'gpt-6.2-sol')!)
    expect(models[1]).toEqual({ id: 'gpt-7-preview', api: 'responses', reasoningLevels: [] })
  })

  test('the ChatGPT plan list keeps only the models it lists, by slug', async () => {
    const { models } = await list(
      { ...openai, ways: openai.ways.filter((w) => w.id === 'chatgpt-plan') },
      {
        data: [
          { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list' },
          { slug: 'internal-x', display_name: 'X', visibility: 'hide' },
        ],
      },
    )
    expect(models.map((m) => m.id)).toEqual(['gpt-6-luna'])
  })

  test('Anthropic and Gemini give context sizes', async () => {
    const claude = await list(anthropic, {
      data: [
        {
          type: 'model',
          id: 'claude-mythos-5-2',
          display_name: 'Claude Mythos 5.2',
          max_input_tokens: 1_000_000,
          max_tokens: 128_000,
        },
      ],
      has_more: false,
    })
    expect(claude.models).toEqual([
      {
        id: 'claude-mythos-5-2',
        name: 'Claude Mythos 5.2',
        api: 'anthropic-messages',
        contextSize: 1_000_000,
        maxOutput: 128_000,
        reasoningLevels: [],
      },
    ])
    const gemini = await list(google, {
      models: [
        {
          name: 'models/gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: ['generateContent', 'countTokens'],
        },
        { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
      ],
    })
    expect(gemini.models.map((m) => [m.id, m.contextSize])).toEqual([['gemini-4-argon', 1_048_576]])
  })

  test('xAI and OpenRouter prices become USD per million tokens', async () => {
    const grok = await list(xai, {
      data: [
        {
          id: 'grok-5-preview',
          context_length: 500_000,
          prompt_text_token_price: 20_000,
          cached_prompt_text_token_price: 5_000,
          completion_text_token_price: 60_000,
          capabilities: { reasoning_effort: ['low', 'high'] },
        },
      ],
    })
    expect(grok.models[0]).toEqual({
      id: 'grok-5-preview',
      api: 'responses',
      contextSize: 500_000,
      reasoningLevels: ['low', 'high'],
      prices: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 2 },
    })
    const routed = await list(openrouter, {
      data: [
        {
          id: 'anthropic/claude-haiku-5.5',
          name: 'Anthropic: Claude Haiku 5.5',
          context_length: 1_000_000,
          pricing: {
            prompt: '0.0000001',
            completion: '0.0000005',
            input_cache_read: '0.00000001',
            input_cache_write: '0.000000125',
          },
          reasoning: { supported_efforts: ['max', 'high', 'low', 'none'] },
        },
      ],
    })
    expect(routed.models[0]).toMatchObject({
      id: 'anthropic/claude-haiku-5.5',
      api: 'chat-completions',
      contextSize: 1_000_000,
      reasoningLevels: ['off', 'low', 'high', 'max'],
      compat: { cacheControl: true },
    })
    const prices = routed.models[0]?.prices
    expect(prices?.input).toBeCloseTo(0.1, 9)
    expect(prices?.output).toBeCloseTo(0.5, 9)
    expect(prices?.cacheRead).toBeCloseTo(0.01, 9)
    expect(prices?.cacheWrite).toBeCloseTo(0.125, 9)
  })

  test('Mistral lists a model once whatever its aliases, and leaves out what calls no tool', async () => {
    const { models } = await list(mistral, {
      object: 'list',
      data: [
        card('mistral-large-latest', ['mistral-large-4-0']),
        card('mistral-large-4', ['mistral-large-4-0']),
        card('mistral-next-2701', ['mistral-next-latest']),
        card('mistral-next-latest', ['mistral-next-2701']),
        card('mistral-embed', [], false),
      ],
    })
    expect(models.map((m) => [m.id, m.contextSize])).toEqual([
      ['mistral-large-4', 1_000_000],
      ['mistral-next-2701', 262_144],
    ])
    expect(models[0]?.prices).toEqual({ input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.7 })
    // A model the description does not know speaks the API as the others do.
    expect(models[1]?.compat).toEqual(models[0]!.compat!)
  })

  test('OpenCode Go gives each model its API, and leaves out what is not a text model', async () => {
    const { models } = await list(opencodeGo, {
      object: 'list',
      data: [
        {
          id: 'minimax-m4',
          type: 'chat',
          name: 'MiniMax M4',
          capabilities: {
            reasoning: { supported: true, effort: ['low', 'medium', 'high', 'xhigh', 'max'] },
          },
          limit: { context: 1_000_000, output: 262_144 },
          cost: { text: { input: { price: 0.8, cache: { read: 0.05 } }, output: { price: 3.1 } } },
          api: {
            'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' },
            messages: { base_url: 'https://opencode.ai/inference/go/anthropic/v1' },
          },
          recommended_api: 'chat-completions',
        },
        {
          id: 'gpt-6-luna',
          type: 'chat',
          capabilities: { reasoning: { effort: ['none', 'low'] } },
          limit: { context: 1_050_000, output: 128_000 },
          cost: {
            text: {
              input: { price: 0.1, cache: { read: 0.01, write: { '30m': 0.125, '12h': 0.25 } } },
              output: { price: 0.5 },
            },
          },
          api: { responses: { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
          recommended_api: 'responses',
        },
        { id: 'text-embedding-3-small', type: 'embedding', api: { embeddings: {} } },
      ],
    })
    expect(models.map((m) => [m.id, m.api])).toEqual([
      ['minimax-m4', 'chat-completions'],
      ['gpt-6-luna', 'responses'],
    ])
    const fresh = models[0]
    expect(fresh).toMatchObject({
      contextSize: 1_000_000,
      prices: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0.8 },
    })
  })

  test('a model server the application describes lists its models at /models', async () => {
    const local = genericProvider({
      id: 'llama',
      name: 'llama.cpp',
      baseUrl: 'http://100.80.210.91:8080/v1',
      api: 'chat-completions',
    })
    const { models, url } = await list(local, {
      object: 'list',
      data: [{ id: 'qwen3.8-flash.gguf', object: 'model' }],
    })
    expect(url).toBe('http://100.80.210.91:8080/v1/models')
    expect(models).toEqual([
      { id: 'qwen3.8-flash.gguf', api: 'chat-completions', reasoningLevels: [] },
    ])
  })
})

describe('the descriptions', () => {
  const DATE = /^\d{4}-\d{2}-\d{2}$/

  for (const provider of PROVIDERS) {
    test(`${provider.id} cites its terms and its prices, each with the day it was read`, () => {
      expect(provider.pricing?.url).toStartWith('https://')
      expect(provider.pricing?.read).toMatch(DATE)
      expect(provider.ways.length).toBeGreaterThan(0)
      for (const way of provider.ways) {
        expect(way.terms?.url).toStartWith('https://')
        expect(way.terms?.read).toMatch(DATE)
        expect(way.terms?.quote.length).toBeGreaterThan(20)
      }
      for (const model of provider.models) {
        expect(model.contextSize).toBeGreaterThan(0)
        expect(model.prices).toBeDefined()
        expect(provider.endpoints[model.api]).toStartWith('https://')
      }
    })
  }

  test('the ways open only to a kind of application carry that condition', () => {
    const conditioned = PROVIDERS.flatMap((p) =>
      p.ways.filter((w) => w.condition).map((w) => [p.id, w.id, w.condition?.id]),
    )
    expect(conditioned).toEqual([
      ['openai', 'chatgpt-plan', 'open-source-where-its-user-is'],
      ['opencode-go', 'api-key', 'coding-agent'],
    ])
  })
})

import { describe, expect, test } from 'bun:test'
import { Effect, Exit, Fiber, Stream } from 'effect'

import {
  createHarness,
  type HarnessEvent,
  memoryJournal,
  ModelCutShort,
  ModelFailed,
  type ModelPort,
  type ModelRequest,
  permissionsFromPromise,
  type SendFailed,
  toolsFromPromise,
  type ViewEntry,
} from '@workers-intelligence-commons/harness'

import {
  anthropic,
  genericProvider,
  google,
  mistral,
  type ModelInfo,
  multiProviderModel,
  type MultiProviderModelOptions,
  openai,
  opencodeGo,
  openrouter,
  openWays,
  type Provider,
  xai,
} from '../src/index.ts'
import {
  anthropicMessages,
  chatCompletions,
  gemini,
  responses,
  sse,
  streamResponse,
} from './fixtures/streams.ts'
import {
  bodyOf,
  failureOf,
  fakeFetch,
  headersOf,
  request,
  run,
  runAll,
  valueOf,
} from './support.ts'

const at = '2026-01-01T00:00:00.000Z'

const serving = genericProvider({
  id: 'serving',
  name: 'wic-serving',
  baseUrl: 'http://serving.test/v1/',
  api: 'responses',
  models: [
    { id: 'small', api: 'responses', contextSize: 32_000, reasoningLevels: ['off', 'low', 'high'] },
  ],
})

function port(
  options: Partial<MultiProviderModelOptions> & Pick<MultiProviderModelOptions, 'fetch'>,
): ModelPort {
  const made = multiProviderModel({
    provider: serving,
    way: 'default',
    model: 'small',
    credential: () => 'unused',
    retryDelayMs: 1,
    ...options,
  })
  if ('_tag' in made) throw new Error(`refused: ${JSON.stringify(made)}`)
  return made
}

const completed = (output: unknown[], usage?: unknown) => ({
  type: 'response.completed',
  response: { output, ...(usage ? { usage } : {}) },
})

const message = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] })

const answer =
  (events: unknown[], tail = '') =>
  () =>
    streamResponse(sse(events, false, tail))

const empty: ModelRequest = { ...request, view: [] }

/** A fetch that cannot reach the provider. */
const unreachable = () => {
  throw new TypeError('fetch failed')
}

describe('the networking, on an Open Responses server', () => {
  test('states the context size and levels of its model', () => {
    const p = port({ fetch: fakeFetch([]).fetch })
    expect(p.contextSize).toBe(32_000)
    expect(p.reasoningLevels).toEqual(['off', 'low', 'high'])
  })

  test('posts one stateless request through the given fetch, with no credentials of its own', async () => {
    const { fetch, calls } = fakeFetch([answer([completed([message('hi')])])])
    await run(port({ fetch }), { ...empty, reasoning: 'high' })
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.url).toBe('http://serving.test/v1/responses')
    expect(call.init.method).toBe('POST')
    expect(call.init.headers).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
    })
    const sent = bodyOf(call)
    expect(sent).toMatchObject({
      model: 'small',
      instructions: 'Be brief.',
      stream: true,
      store: false,
      reasoning: { effort: 'high' },
    })
    expect(sent.previous_response_id).toBeUndefined()
  })

  test('streams deltas, then each part whole', async () => {
    const { fetch } = fakeFetch([
      answer(
        [
          { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
          { type: 'response.output_text.delta', delta: 'Hel' },
          { type: 'response.output_text.delta', delta: 'lo' },
          completed([
            {
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'thinking' }],
              encrypted_content: 'sealed',
            },
            message('Hello'),
            { type: 'function_call', call_id: 'k1', name: 'echo', arguments: '{"text":"x"}' },
          ]),
        ],
        'data: [DONE]\n\n',
      ),
    ])
    expect(valueOf(await run(port({ fetch }), empty))).toEqual([
      { type: 'reasoning_delta', text: 'thinking' },
      { type: 'text_delta', text: 'Hel' },
      { type: 'text_delta', text: 'lo' },
      {
        type: 'part',
        part: {
          type: 'reasoning',
          text: 'thinking',
          opaque: {
            provider: 'serving:responses:small',
            data: {
              encrypted_content: 'sealed',
              summary: [{ type: 'summary_text', text: 'thinking' }],
            },
          },
        },
      },
      { type: 'part', part: { type: 'text', text: 'Hello' } },
      {
        type: 'part',
        part: { type: 'tool_call', callId: 'k1', tool: 'echo', input: { text: 'x' } },
      },
    ])
  })

  test('stops reading at the final event', async () => {
    const { fetch } = fakeFetch([
      answer([completed([message('done')]), { type: 'response.output_text.delta', delta: 'late' }]),
    ])
    expect(valueOf(await run(port({ fetch }), empty))).toEqual([
      { type: 'part', part: { type: 'text', text: 'done' } },
    ])
  })

  test('reports the usage of each response as an event, the cached tokens apart', async () => {
    const { fetch } = fakeFetch([
      answer([
        completed([message('ok')], {
          input_tokens: 100,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 60 },
        }),
      ]),
    ])
    expect(valueOf(await run(port({ fetch }), empty))).toEqual([
      { type: 'part', part: { type: 'text', text: 'ok' } },
      { type: 'usage', usage: { input: 40, output: 7, cacheRead: 60, cacheWrite: 0 } },
    ])
  })

  test('a response cut at the output limit fails after its usage, without its parts', async () => {
    const { fetch } = fakeFetch([
      answer([
        {
          type: 'response.incomplete',
          response: {
            incomplete_details: { reason: 'max_output_tokens' },
            output: [{ type: 'function_call', call_id: 'k1', name: 'echo', arguments: '{"te' }],
            usage: { input_tokens: 10, output_tokens: 64 },
          },
        },
      ]),
    ])
    const { events, exit } = await runAll(port({ fetch }), empty)
    expect(events).toEqual([
      { type: 'usage', usage: { input: 10, output: 64, cacheRead: 0, cacheWrite: 0 } },
    ])
    expect(failureOf(exit)).toEqual(
      new ModelCutShort({
        reason: 'output_limit',
        message: 'The response stopped early: max_output_tokens.',
      }),
    )
  })

  test('a response stopped by a content filter fails with that reason', async () => {
    const { fetch } = fakeFetch([
      answer([
        {
          type: 'response.incomplete',
          response: { incomplete_details: { reason: 'content_filter' }, output: [] },
        },
      ]),
    ])
    expect(failureOf(await run(port({ fetch }), empty))).toMatchObject({
      _tag: 'ModelCutShort',
      reason: 'content_filter',
    })
  })

  test('retries a transient status before the stream starts', async () => {
    const { fetch, calls } = fakeFetch([
      () => new Response('busy', { status: 503 }),
      () => {
        throw new TypeError('connection reset')
      },
      answer([completed([message('ok')])]),
    ])
    const exit = await run(port({ fetch }), empty)
    expect(calls).toHaveLength(3)
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  test('fails with the last error once the retries are spent', async () => {
    const { fetch, calls } = fakeFetch(
      Array.from(
        { length: 3 },
        () => () =>
          Response.json({ error: { message: 'slow down', code: 'rate' } }, { status: 429 }),
      ),
    )
    const exit = await run(port({ fetch, retries: 2 }), empty)
    expect(calls).toHaveLength(3)
    expect(failureOf(exit)).toEqual(
      new ModelFailed({ message: 'slow down', status: 429, code: 'rate', retryable: true }),
    )
  })

  test('does not retry a refusal', async () => {
    const { fetch, calls } = fakeFetch([() => new Response('bad body', { status: 400 })])
    const exit = await run(port({ fetch }), empty)
    expect(calls).toHaveLength(1)
    expect(failureOf(exit)).toEqual(
      new ModelFailed({ message: 'bad body', status: 400, retryable: false }),
    )
  })

  test('a provider out of reach is a retryable failure, with no status', async () => {
    const { fetch } = fakeFetch([unreachable, unreachable])
    const failure = failureOf(await run(port({ fetch, retries: 1 }), empty))
    expect(failure).toMatchObject({ _tag: 'ModelFailed', retryable: true })
    expect(failure).not.toHaveProperty('status')
  })

  test('refuses a tool name the specification forbids, without calling the service', async () => {
    const { fetch, calls } = fakeFetch([])
    const exit = await run(port({ fetch }), {
      ...empty,
      tools: [{ name: 'bad name', description: '', inputSchema: {}, modes: ['awaited'] }],
    })
    expect(calls).toHaveLength(0)
    expect(failureOf(exit)).toBeInstanceOf(ModelFailed)
  })

  test('fails when the service reports a failed response', async () => {
    const { fetch } = fakeFetch([
      answer([
        { type: 'response.output_text.delta', delta: 'par' },
        {
          type: 'response.failed',
          response: { error: { code: 'server_error', message: 'it broke' } },
        },
      ]),
    ])
    expect(failureOf(await run(port({ fetch }), empty))).toEqual(
      new ModelFailed({ message: 'it broke', code: 'server_error', retryable: true }),
    )
  })

  test('a failed response reports its usage before it fails', async () => {
    const { fetch } = fakeFetch([
      answer([
        {
          type: 'response.failed',
          response: {
            error: { code: 'server_error', message: 'it broke' },
            usage: { input_tokens: 12, output_tokens: 3 },
          },
        },
      ]),
    ])
    const { events, exit } = await runAll(port({ fetch }), empty)
    expect(events).toEqual([
      { type: 'usage', usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 } },
    ])
    expect(failureOf(exit)).toMatchObject({ _tag: 'ModelFailed', code: 'server_error' })
  })

  test('fails when the stream ends without a final response', async () => {
    const { fetch } = fakeFetch([answer([{ type: 'response.output_text.delta', delta: 'cut' }])])
    expect(failureOf(await run(port({ fetch }), empty))).toEqual(
      new ModelFailed({
        message: 'The model stream stopped without a final response.',
        retryable: true,
      }),
    )
  })

  test('fails on an event that is not JSON', async () => {
    const { fetch } = fakeFetch([() => streamResponse('data: {not json\n\n')])
    expect(failureOf(await run(port({ fetch }), empty))).toBeInstanceOf(ModelFailed)
  })

  test('aborts the request when the stream is interrupted', async () => {
    let aborted = false
    const fetch = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        })
      })) as unknown as typeof globalThis.fetch
    const fiber = Effect.runFork(Stream.runCollect(port({ fetch }).stream(empty)))
    await Bun.sleep(5)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(aborted).toBe(true)
  })

  test('a turn is written to the journal from the streamed parts', async () => {
    const { fetch, calls } = fakeFetch([
      answer([
        { type: 'response.output_text.delta', delta: 'Hi' },
        completed([message('Hi there')]),
      ]),
    ])
    const journal = memoryJournal()
    const harness = createHarness({
      model: port({ fetch }),
      tools: toolsFromPromise({ list: () => [], run: async () => ({ type: 'done', output: [] }) }),
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal,
    })
    const events: (HarnessEvent | SendFailed)[] = []
    for await (const event of harness.send('c1', {
      type: 'message',
      parts: [{ type: 'text', text: 'Hello' }],
      at,
    })) {
      events.push(event)
    }
    expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(events).toContainEqual({ type: 'text_delta', text: 'Hi' })
    expect(bodyOf(calls[0]!).input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    ])
    expect(journal.items('c1').some((i) => i.kind === 'text' && i.text === 'Hi there')).toBe(true)
  })
})

/** A port on a built-in provider, opened whatever the way's condition. */
function on(
  provider: Provider,
  model: string,
  fetch: typeof globalThis.fetch,
  extra: Partial<MultiProviderModelOptions> = {},
): ModelPort {
  const way = extra.way ?? 'api-key'
  const condition = provider.ways.find((w) => w.id === way)?.condition
  const made = multiProviderModel({
    provider,
    way,
    model,
    credential: () => 'sk-secret',
    fetch,
    retryDelayMs: 1,
    ...(condition ? { conditionsMet: [condition.id] } : {}),
    ...extra,
  })
  if ('_tag' in made) throw new Error(`refused: ${JSON.stringify(made)}`)
  return made
}

describe('credentials', () => {
  const cases: [string, Provider, string, (url: URL, h: Headers) => void][] = [
    [
      'OpenAI, as a bearer token',
      openai,
      'gpt-6.2-sol',
      (url, h) => {
        expect(url.href).toBe('https://api.openai.com/v1/responses')
        expect(h.get('authorization')).toBe('Bearer sk-secret')
      },
    ],
    [
      'Anthropic, in x-api-key, with the API version',
      anthropic,
      'claude-sonnet-5-5',
      (url, h) => {
        expect(url.href).toBe('https://api.anthropic.com/v1/messages')
        expect(h.get('x-api-key')).toBe('sk-secret')
        expect(h.get('authorization')).toBeNull()
        expect(h.get('anthropic-version')).toBe('2026-10-21')
      },
    ],
    [
      'Google, as the key query parameter',
      google,
      'gemini-4-carbon',
      (url, h) => {
        expect(url.origin + url.pathname).toBe(
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:streamGenerateContent',
        )
        expect(url.searchParams.get('alt')).toBe('sse')
        expect(url.searchParams.get('key')).toBe('sk-secret')
        expect(h.get('authorization')).toBeNull()
      },
    ],
    [
      'xAI, as a bearer token',
      xai,
      'grok-4.7',
      (url, h) => {
        expect(url.href).toBe('https://api.x.ai/v1/responses')
        expect(h.get('authorization')).toBe('Bearer sk-secret')
      },
    ],
    [
      'Mistral, as a bearer token',
      mistral,
      'mistral-large-4',
      (url, h) => {
        expect(url.href).toBe('https://api.mistral.ai/v1/responses')
        expect(h.get('authorization')).toBe('Bearer sk-secret')
      },
    ],
    [
      'OpenRouter, as a bearer token',
      openrouter,
      'x-ai/grok-4.7',
      (url, h) => {
        expect(url.href).toBe('https://openrouter.ai/api/v1/chat/completions')
        expect(h.get('authorization')).toBe('Bearer sk-secret')
      },
    ],
    [
      'OpenCode Go, as a bearer token at the address of the model’s API',
      opencodeGo,
      'claude-haiku-5-5',
      (url, h) => {
        expect(url.href).toBe('https://opencode.ai/inference/go/anthropic/v1/messages')
        expect(h.get('authorization')).toBe('Bearer sk-secret')
      },
    ],
  ]
  for (const [name, provider, model, check] of cases) {
    test(`${name}`, async () => {
      const { fetch, calls } = fakeFetch([() => new Response('{}', { status: 400 })])
      await run(on(provider, model, fetch))
      const call = calls[0]!
      check(new URL(call.url), headersOf(call))
    })
  }

  test('Mistral caches under the conversation, and gets only fields it documents', async () => {
    const { fetch, calls } = fakeFetch([() => new Response('{}', { status: 400 })])
    await run(on(mistral, 'mistral-large-4', fetch))
    const body = bodyOf(calls[0]!)
    expect(body).toMatchObject({ prompt_cache_key: 'c1', store: false })
    expect(body).not.toHaveProperty('include')
  })

  test('a refusal that lists its details gives them as text', async () => {
    const body = JSON.stringify({ detail: [{ loc: ['body', 'model'], msg: 'Field required' }] })
    const { fetch } = fakeFetch([() => new Response(body, { status: 422 })])
    const failure = failureOf(await run(on(mistral, 'mistral-large-4', fetch)))
    expect(failure).toMatchObject({ status: 422, message: body, retryable: false })
  })

  test('the credential is read at each call, and its headers go with it', async () => {
    const asked: unknown[] = []
    let n = 0
    const { fetch, calls } = fakeFetch([
      () => new Response('{}', { status: 400 }),
      () => new Response('{}', { status: 400 }),
    ])
    const p = on(openai, 'gpt-6-luna', fetch, {
      credential: (way) => {
        asked.push(way)
        n++
        return { secret: `token-${n}`, headers: { 'openai-organization': 'org-1' } }
      },
    })
    await run(p)
    await run(p)
    expect(asked).toEqual([
      { provider: 'openai', way: 'api-key' },
      { provider: 'openai', way: 'api-key' },
    ])
    expect(calls.map((c) => headersOf(c).get('authorization'))).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ])
    expect(headersOf(calls[0]!).get('openai-organization')).toBe('org-1')
  })

  test('a credential that cannot be read fails the call, and nothing is sent', async () => {
    const { fetch, calls } = fakeFetch([])
    const exit = await run(
      on(anthropic, 'claude-opus-5-5', fetch, {
        credential: () => Promise.reject(new Error('signed out')),
      }),
    )
    expect(calls).toHaveLength(0)
    expect(failureOf(exit)).toMatchObject({ _tag: 'ModelFailed', retryable: false })
  })

  test('a server that asks for no credential is never asked one', async () => {
    let asked = false
    const { fetch, calls } = fakeFetch([() => new Response('{}', { status: 400 })])
    await run(
      port({
        fetch,
        credential: () => {
          asked = true
          return 'x'
        },
      }),
    )
    expect(asked).toBe(false)
    expect(headersOf(calls[0]!).get('authorization')).toBeNull()
  })
})

describe('ways open to a kind of application', () => {
  test('are off until the application declares it meets their condition', () => {
    const fetch = fakeFetch([]).fetch
    const base = { credential: () => 'k', fetch }
    expect(
      multiProviderModel({ ...base, provider: opencodeGo, way: 'api-key', model: 'kimi-k3' }),
    ).toEqual({
      _tag: 'WayClosed',
      way: 'api-key',
      condition: 'coding-agent',
    })
    expect(
      multiProviderModel({ ...base, provider: openai, way: 'chatgpt-plan', model: 'gpt-6-luna' }),
    ).toEqual({
      _tag: 'WayClosed',
      way: 'chatgpt-plan',
      condition: 'open-source-where-its-user-is',
    })
    // Another condition does not open them.
    expect(
      multiProviderModel({
        ...base,
        provider: openai,
        way: 'chatgpt-plan',
        model: 'gpt-6-luna',
        conditionsMet: ['coding-agent'],
      }),
    ).toMatchObject({ _tag: 'WayClosed' })
    const opened = multiProviderModel({
      ...base,
      provider: opencodeGo,
      way: 'api-key',
      model: 'kimi-k3',
      conditionsMet: ['coding-agent'],
    })
    expect('_tag' in opened).toBe(false)
  })

  test('are listed only once their condition is declared met', () => {
    expect(openWays(openai).map((w) => w.id)).toEqual(['api-key'])
    expect(openWays(openai, ['open-source-where-its-user-is']).map((w) => w.id)).toEqual([
      'api-key',
      'chatgpt-plan',
    ])
    expect(openWays(opencodeGo)).toEqual([])
  })

  test('the ChatGPT plan does not retry a refusal for its usage limit', async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        Response.json(
          {
            error: {
              message: 'Usage limit reached.',
              code: 'subscription_sharing_usage_limit_exceeded',
            },
          },
          { status: 429 },
        ),
    ])
    const exit = await run(on(openai, 'gpt-6-luna', fetch, { way: 'chatgpt-plan' }))
    expect(calls).toHaveLength(1)
    expect(failureOf(exit)).toMatchObject({
      status: 429,
      code: 'subscription_sharing_usage_limit_exceeded',
    })
  })

  test('the ChatGPT plan sends a stateless streamed request without the fields it refuses', async () => {
    const { fetch, calls } = fakeFetch([responses('text', false)])
    await run(
      on(openai, 'gpt-6-luna', fetch, {
        way: 'chatgpt-plan',
        maxOutputTokens: 1000,
        temperature: 0.2,
      }),
    )
    const sent = bodyOf(calls[0]!)
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/responses')
    expect(sent).toMatchObject({ stream: true, store: false })
    expect(sent).not.toHaveProperty('max_output_tokens')
    expect(sent).not.toHaveProperty('temperature')
    expect(headersOf(calls[0]!).get('authorization')).toBe('Bearer sk-secret')
  })
})

/** The test request, in another conversation. */
const conversation = (id: string): ModelRequest => ({ ...request, conversationId: id })

describe('OpenCode Go', () => {
  test('every request of a conversation carries the same session identifier', async () => {
    const answers = Array.from({ length: 3 }, () => chatCompletions('text', false))
    const { fetch, calls } = fakeFetch(answers)
    const p = on(opencodeGo, 'kimi-k3', fetch)
    await run(p, conversation('conv-a'))
    await run(p, conversation('conv-a'))
    await run(p, conversation('conv-b'))
    expect(calls.map((c) => headersOf(c).get('x-opencode-session'))).toEqual([
      'conv-a',
      'conv-a',
      'conv-b',
    ])
    expect(calls[0]!.url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions')
  })

  test('the application can give the session and its own user agent through the call context', async () => {
    const { fetch, calls } = fakeFetch([chatCompletions('text', false)])
    await run(
      on(opencodeGo, 'kimi-k3', fetch, {
        context: (r) => ({ conversationId: `wica-${r.conversationId}`, userAgent: 'wica/1.0' }),
      }),
    )
    expect(headersOf(calls[0]!).get('x-opencode-session')).toBe('wica-c1')
    expect(headersOf(calls[0]!).get('user-agent')).toBe('wica/1.0')
  })

  test('a request without a session identifier is refused, and nothing is sent', async () => {
    const { fetch, calls } = fakeFetch([])
    const exit = await run(
      on(opencodeGo, 'kimi-k3', fetch, { context: () => ({ conversationId: '' }) }),
    )
    expect(calls).toHaveLength(0)
    expect(failureOf(exit)).toMatchObject({ _tag: 'ModelFailed', retryable: false })
  })

  test('each model is reached through its own API', async () => {
    const { fetch, calls } = fakeFetch([gemini('text'), responses('text', false)])
    await run(on(opencodeGo, 'gemini-4-argon', fetch))
    await run(on(opencodeGo, 'gpt-6-luna', fetch))
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent',
      '/inference/go/openai/v1/responses',
    ])
  })
})

describe('Anthropic linked billing', () => {
  test('bills the user profile the call context names', async () => {
    const { fetch, calls } = fakeFetch([anthropicMessages('text', true)])
    await run(
      on(anthropic, 'claude-opus-5-5', fetch, {
        way: 'linked-billing',
        context: (r) => ({ conversationId: r.conversationId, userProfileId: 'uprof_01HV9Z' }),
      }),
    )
    const h = headersOf(calls[0]!)
    expect(h.get('authorization')).toBe('Bearer sk-secret')
    expect(h.get('x-api-key')).toBeNull()
    expect(h.get('anthropic-user-profile-id')).toBe('uprof_01HV9Z')
    expect(h.get('anthropic-beta')).toBe('user-profiles-billing-2026-10-01')
    expect(bodyOf(calls[0]!).billing_policy).toEqual({
      type: 'billing_policy',
      bill_to: 'user_profile',
    })
  })

  test('without a user profile, nothing is sent', async () => {
    const { fetch, calls } = fakeFetch([])
    const exit = await run(on(anthropic, 'claude-opus-5-5', fetch, { way: 'linked-billing' }))
    expect(calls).toHaveLength(0)
    expect(failureOf(exit)).toMatchObject({ _tag: 'ModelFailed', retryable: false })
  })

  test('a refusal keeps the linked billing error code', async () => {
    const { fetch } = fakeFetch([
      () =>
        Response.json(
          {
            type: 'error',
            error: {
              type: 'billing_error',
              message: 'Spend limit reached.',
              details: { error_code: 'linked_organization_spend_limit_reached' },
            },
          },
          { status: 402 },
        ),
    ])
    const exit = await run(
      on(anthropic, 'claude-opus-5-5', fetch, {
        way: 'linked-billing',
        context: () => ({ conversationId: 'c1', userProfileId: 'uprof_1' }),
      }),
    )
    expect(failureOf(exit)).toEqual(
      new ModelFailed({
        message: 'Spend limit reached.',
        status: 402,
        code: 'linked_organization_spend_limit_reached',
        retryable: false,
      }),
    )
  })
})

describe('content filters and early stops, in each API', () => {
  const cases: [string, Provider, string, () => Response][] = [
    [
      'Chat Completions',
      openrouter,
      'x-ai/grok-4.7',
      () =>
        streamResponse(
          sse([
            { choices: [{ index: 0, delta: { content: 'I' }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] },
            '[DONE]',
          ]),
        ),
    ],
    [
      'Anthropic Messages',
      anthropic,
      'claude-opus-5-5',
      () =>
        streamResponse(
          sse(
            [
              { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } },
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I' } },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { stop_reason: 'refusal' },
                usage: { output_tokens: 2 },
              },
              { type: 'message_stop' },
            ],
            true,
          ),
        ),
    ],
    [
      'Gemini',
      google,
      'gemini-4-carbon',
      () =>
        streamResponse(
          sse([
            {
              candidates: [
                { content: { parts: [{ text: 'I' }], role: 'model' }, finishReason: 'SAFETY' },
              ],
            },
          ]),
        ),
    ],
    [
      'Gemini, a blocked prompt',
      google,
      'gemini-4-carbon',
      () => streamResponse(sse([{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }])),
    ],
  ]
  for (const [name, provider, model, stream] of cases) {
    test(`${name}: a content filter fails the response with that reason, and sends none of it`, async () => {
      const { events, exit } = await runAll(on(provider, model, fakeFetch([stream]).fetch))
      expect(failureOf(exit)).toMatchObject({ _tag: 'ModelCutShort', reason: 'content_filter' })
      expect(events.filter((e) => (e as { type: string }).type === 'part')).toEqual([])
    })
  }
})

describe('failures mid-stream', () => {
  test('Anthropic: an overloaded error may succeed later', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse(
          sse(
            [
              { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } },
              { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
            ],
            true,
          ),
        ),
    ])
    const { events, exit } = await runAll(on(anthropic, 'claude-opus-5-5', fetch))
    expect(failureOf(exit)).toEqual(
      new ModelFailed({ message: 'Overloaded', code: 'overloaded_error', retryable: true }),
    )
    expect(events).toEqual([
      { type: 'usage', usage: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0 } },
    ])
  })

  test('OpenRouter: an error after the stream started fails the response', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse(
          sse([
            { choices: [{ index: 0, delta: { content: 'Par' }, finish_reason: null }] },
            {
              error: { code: 502, message: 'Provider disconnected' },
              choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }],
            },
          ]),
        ),
    ])
    expect(failureOf(await run(on(openrouter, 'x-ai/grok-4.7', fetch)))).toEqual(
      new ModelFailed({ message: 'Provider disconnected', code: '502', retryable: true }),
    )
  })

  test('Gemini: an error status gives its status and whether it may succeed later', async () => {
    const { fetch } = fakeFetch([
      () =>
        Response.json(
          { error: { code: 429, message: 'Quota exceeded.', status: 'RESOURCE_EXHAUSTED' } },
          { status: 429 },
        ),
    ])
    expect(failureOf(await run(on(google, 'gemini-4-carbon', fetch, { retries: 0 })))).toEqual(
      new ModelFailed({
        message: 'Quota exceeded.',
        status: 429,
        code: 'RESOURCE_EXHAUSTED',
        retryable: true,
      }),
    )
  })

  test('Anthropic: a timeout may succeed later', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse(
          sse([{ type: 'error', error: { type: 'timeout_error', message: 'Timed out' } }], true),
        ),
    ])
    expect(failureOf(await run(on(anthropic, 'claude-opus-5-5', fetch)))).toEqual(
      new ModelFailed({ message: 'Timed out', code: 'timeout_error', retryable: true }),
    )
  })

  test('Responses: an error event with its code at the top level gives that code and message', async () => {
    const { fetch } = fakeFetch([
      answer([{ type: 'error', code: 'rate_limit_exceeded', message: 'Slow down', param: null }]),
    ])
    expect(failureOf(await run(port({ fetch }), empty))).toEqual(
      new ModelFailed({ message: 'Slow down', code: 'rate_limit_exceeded', retryable: true }),
    )
  })

  test('Chat Completions: a response that finishes on an error still counts its tokens', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse(
          sse([
            { choices: [{ index: 0, delta: { content: 'Par' }, finish_reason: null }] },
            { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } },
            { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] },
          ]),
        ),
    ])
    const { events, exit } = await runAll(on(openrouter, 'x-ai/grok-4.7', fetch))
    expect(failureOf(exit)).toBeInstanceOf(ModelFailed)
    expect(events).toContainEqual({
      type: 'usage',
      usage: { input: 20, output: 4, cacheRead: 0, cacheWrite: 0 },
    })
  })
})

/** A Chat Completions chunk that carries pieces of tool calls. */
const call = (tool_calls: unknown[], finish: string | null = null) => ({
  choices: [{ index: 0, delta: { tool_calls }, finish_reason: finish }],
})

describe('Chat Completions tool calls', () => {
  test('parallel calls that arrive without an index stay apart, keyed by their id', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse(
          sse([
            call([{ id: 'k1', type: 'function', function: { name: 'read', arguments: '' } }]),
            call([{ function: { arguments: '{"p":1}' } }]),
            call([{ id: 'k2', type: 'function', function: { name: 'read', arguments: '{"p"' } }]),
            call([{ function: { arguments: ':2}' } }]),
            call([], 'tool_calls'),
            '[DONE]',
          ]),
        ),
    ])
    const events = valueOf(await run(on(openrouter, 'x-ai/grok-4.7', fetch)))
    expect(events.filter((e) => e.type === 'part')).toEqual([
      { type: 'part', part: { type: 'tool_call', callId: 'k1', tool: 'read', input: { p: 1 } } },
      { type: 'part', part: { type: 'tool_call', callId: 'k2', tool: 'read', input: { p: 2 } } },
    ])
  })
})

/** The view entries the harness writes for the parts of a response. */
const asView = (parts: unknown[]): ViewEntry[] =>
  parts.map((p, i) => {
    const part = p as { type: string } & Record<string, unknown>
    const id = `r${i}`
    if (part.type === 'text') return { id, at, kind: 'text', text: part.text } as ViewEntry
    if (part.type === 'reasoning')
      return { id, at, kind: 'reasoning', ...part } as unknown as ViewEntry
    return { id, at, kind: 'tool_call', ...part, mode: 'awaited' } as unknown as ViewEntry
  })

/** The parts of a response, then the request that follows it with the call's result. */
async function roundTrip(p: ModelPort, fetchCalls: { init: RequestInit }[]) {
  const parts = valueOf(await run(p)).flatMap((e) => (e.type === 'part' ? [e.part] : []))
  const followUp: ModelRequest = {
    ...request,
    view: [
      ...request.view,
      ...asView(parts),
      { id: 'res', at, kind: 'tool_result', callId: 'k1', output: [{ type: 'text', text: 'hi' }] },
    ],
  }
  await run(p, followUp)
  return { parts, body: bodyOf(fetchCalls[1] as { url: string; init: RequestInit }) }
}

/** Anthropic thinks, redacts a thought, and calls echo. */
const thinking = () =>
  streamResponse(
    sse(
      [
        { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Use echo.' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'EqQBCgIYAh' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'redacted_thinking', data: 'EmwKAhgB' },
        },
        { type: 'content_block_stop', index: 1 },
        {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'k1', name: 'echo', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"text":"hi"}' },
        },
        { type: 'content_block_stop', index: 2 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 30 },
        },
        { type: 'message_stop' },
      ],
      true,
    ),
  )

/** Gemini thinks, then signs a text and a call. */
const signed = () =>
  streamResponse(
    sse([
      {
        candidates: [{ content: { role: 'model', parts: [{ text: 'Checking', thought: true }] } }],
      },
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'Calling echo.', thoughtSignature: 'SIG_TEXT' },
                {
                  functionCall: { id: 'k1', name: 'echo', args: { text: 'hi' } },
                  thoughtSignature: 'SIG_CALL',
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 30,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 4,
        },
      },
    ]),
  )

/** OpenRouter reasons with encrypted details, then calls echo. */
const reasoned = () =>
  streamResponse(
    sse([
      { choices: [{ index: 0, delta: { reasoning: 'Use ' }, finish_reason: null }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              reasoning: 'echo.',
              reasoning_details: [{ type: 'reasoning.encrypted', data: 'ENC', index: 0 }],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'k1', function: { name: 'echo', arguments: '{"text":"hi"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      '[DONE]',
    ]),
  )

describe('opaque reasoning', () => {
  test('Anthropic: a thinking block goes back whole, before its call', async () => {
    const { fetch, calls } = fakeFetch([thinking, anthropicMessages('text', true)])
    const p = on(anthropic, 'claude-opus-5-5', fetch)
    const { parts, body } = await roundTrip(p, calls)
    expect(parts[0]).toMatchObject({ type: 'reasoning', text: 'Use echo.' })
    const messages = body.messages as { role: string; content: unknown[] }[]
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Use echo.', signature: 'EqQBCgIYAh' },
        { type: 'redacted_thinking', data: 'EmwKAhgB' },
        { type: 'tool_use', id: 'k1', name: 'echo', input: { text: 'hi' } },
      ],
    })
  })

  test('Anthropic: another model’s thinking does not go to this one', async () => {
    const { fetch, calls } = fakeFetch([anthropicMessages('text', true)])
    const view: ViewEntry[] = [
      ...request.view,
      {
        id: 'r',
        at,
        kind: 'reasoning',
        opaque: {
          provider: 'anthropic:anthropic-messages:claude-sonnet-5-5',
          data: { block: { type: 'thinking', thinking: 'x', signature: 's' } },
        },
      },
      { id: 't', at, kind: 'text', text: 'Hi.' },
      { id: 'm2', at, kind: 'message', parts: [{ type: 'text', text: 'And?' }] },
    ]
    await run(on(anthropic, 'claude-opus-5-5', fetch), { ...request, view })
    expect(JSON.stringify(bodyOf(calls[0]!))).not.toContain('thinking"')
  })

  test('Gemini: thought signatures go back on the call and text they came with', async () => {
    const { fetch, calls } = fakeFetch([signed, gemini('text')])
    const { parts, body } = await roundTrip(on(google, 'gemini-4-carbon', fetch), calls)
    expect(parts.filter((p) => p.type === 'tool_call')).toEqual([
      { type: 'tool_call', callId: 'k1', tool: 'echo', input: { text: 'hi' } },
    ])
    const contents = body.contents as { role: string; parts: unknown[] }[]
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [
        { thought: true, text: 'Checking' },
        { text: 'Calling echo.', thoughtSignature: 'SIG_TEXT' },
        {
          functionCall: { id: 'k1', name: 'echo', args: { text: 'hi' } },
          thoughtSignature: 'SIG_CALL',
        },
      ],
    })
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [{ functionResponse: { id: 'k1', name: 'echo', response: { output: 'hi' } } }],
    })
  })

  test('Chat Completions: the reasoning goes back in the field it came in', async () => {
    const { fetch, calls } = fakeFetch([reasoned, chatCompletions('text', true)])
    const { body } = await roundTrip(on(openrouter, 'x-ai/grok-4.7', fetch), calls)
    const messages = body.messages as Record<string, unknown>[]
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'k1', type: 'function', function: { name: 'echo', arguments: '{"text":"hi"}' } },
      ],
      reasoning: 'Use echo.',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'ENC', index: 0 }],
    })
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'k1', content: 'hi' })
  })

  test('Chat Completions: a turn of another model’s reasoning alone is not sent', async () => {
    const { fetch, calls } = fakeFetch([chatCompletions('text', true)])
    const view: ViewEntry[] = [
      ...request.view,
      {
        id: 'r',
        at,
        kind: 'reasoning',
        opaque: {
          provider: 'anthropic:anthropic-messages:claude-opus-5-5',
          data: { block: { type: 'thinking', thinking: 'x', signature: 's' } },
        },
      },
      { id: 'm2', at, kind: 'message', parts: [{ type: 'text', text: 'And?' }] },
    ]
    await run(on(openrouter, 'x-ai/grok-4.7', fetch), { ...request, view })
    expect(bodyOf(calls[0]!).messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hello' },
      { role: 'user', content: 'And?' },
    ])
  })

  test('Chat Completions: a turn of this model’s reasoning alone goes with empty content', async () => {
    const { fetch, calls } = fakeFetch([chatCompletions('text', true)])
    const view: ViewEntry[] = [
      ...request.view,
      {
        id: 'r',
        at,
        kind: 'reasoning',
        text: 'Hmm.',
        opaque: { provider: 'openrouter:chat-completions:x-ai/grok-4.7', data: { text: 'Hmm.' } },
      },
      { id: 'm2', at, kind: 'message', parts: [{ type: 'text', text: 'And?' }] },
    ]
    await run(on(openrouter, 'x-ai/grok-4.7', fetch), { ...request, view })
    const messages = bodyOf(calls[0]!).messages as Record<string, unknown>[]
    expect(messages[2]).toEqual({ role: 'assistant', content: '', reasoning: 'Hmm.' })
  })
})

/** The body a model call sends for a level. */
const sent = async (
  provider: Provider,
  model: string,
  stream: () => Response,
  reasoning: ModelRequest['reasoning'],
) => {
  const { fetch, calls } = fakeFetch([stream])
  await run(on(provider, model, fetch), { ...request, ...(reasoning ? { reasoning } : {}) })
  return bodyOf(calls[0]!)
}

/** The levels a described model states. */
const levels = (provider: Provider, id: string) =>
  provider.models.find((m: ModelInfo) => m.id === id)?.reasoningLevels

describe('reasoning levels', () => {
  test('Anthropic thinks adaptively at the effort of the level, and turns it off where the model allows', async () => {
    expect(
      await sent(anthropic, 'claude-opus-5-5', anthropicMessages('text', true), 'xhigh'),
    ).toMatchObject({
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'xhigh' },
    })
    const off = await sent(anthropic, 'claude-haiku-5-5', anthropicMessages('text', true), 'off')
    expect(off.thinking).toEqual({ type: 'disabled' })
    expect(off).not.toHaveProperty('output_config')
  })

  test('Gemini thinks at the level of the request, with its thoughts shown', async () => {
    expect((await sent(google, 'gemini-4-neon', gemini('text'), 'xhigh')).generationConfig).toEqual(
      {
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'XHIGH' },
      },
    )
  })

  test('Chat Completions sends the effort where the provider reads it', async () => {
    expect(
      await sent(opencodeGo, 'kimi-k3.1-pro', chatCompletions('text', false), 'low'),
    ).toMatchObject({
      reasoning_effort: 'low',
    })
    expect(
      await sent(openrouter, 'moonshotai/kimi-k3', chatCompletions('text', false), 'off'),
    ).toMatchObject({
      reasoning: { effort: 'none' },
    })
  })

  test('the models state the levels they accept', () => {
    expect(levels(anthropic, 'claude-opus-5-5')).not.toContain('off')
    expect(levels(anthropic, 'claude-haiku-5-5')).toContain('off')
    expect(levels(xai, 'grok-4.3')).toEqual(['off', 'low', 'medium'])
    expect(levels(mistral, 'mistral-large-4')).toEqual(['low', 'medium', 'high'])
  })
})

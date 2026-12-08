import {
  type Api,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Model,
  type Message,
} from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { githubCopilotProvider } from '@earendil-works/pi-ai/providers/github-copilot'
import { kimiCodingProvider } from '@earendil-works/pi-ai/providers/kimi-coding'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import {
  type AssistantPart,
  CALL_TOOL,
  type ModelEvent,
  ModelFailed,
  type ModelRequest,
  type PresentedTool,
  SEARCH_TOOL,
  type ViewEntry,
} from '@workers-intelligence-commons/harness'
import { describe, expect, test } from 'bun:test'
import {
  CONFORMANCE_USAGE,
  modelConformance,
  runSuite,
} from '@workers-intelligence-commons/testing'
import { Effect, Stream } from 'effect'

import {
  fromPiMessage,
  nativeToolLoading,
  piModel,
  piReasoning,
  toPiContext,
} from '@workers-intelligence-commons/model-pi'

const at = '2026-10-30T10:00:00.000Z'
let seq = 0
const entry = (body: { kind: ViewEntry['kind'] } & Record<string, unknown>): ViewEntry =>
  ({ id: `i${++seq}`, at, ...body }) as ViewEntry

const message = (text: string) => entry({ kind: 'message', parts: [{ type: 'text', text }] })

/** The response parts as the view entries the harness writes for them. */
const asView = (parts: AssistantPart[]): ViewEntry[] =>
  parts.map((p) =>
    p.type === 'text'
      ? entry({ kind: 'text', text: p.text })
      : p.type === 'reasoning'
        ? entry({ kind: 'reasoning', ...p })
        : entry({ kind: 'tool_call', ...p, mode: 'awaited' }),
  )

const result = (callId: string, text: string) =>
  entry({ kind: 'tool_result', callId, output: [{ type: 'text', text }] })

const present = (name: string): PresentedTool => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: 'object', properties: {} },
  modes: ['awaited'],
})

const request = (view: ViewEntry[], toolSearch = false): ModelRequest => ({
  conversationId: 'c1',
  instructions: 'Be brief.',
  tools: toolSearch ? [present(SEARCH_TOOL.name), present(CALL_TOOL.name)] : [present('echo')],
  toolSearch,
  view,
})

const collect = (stream: Stream.Stream<ModelEvent, unknown>) =>
  Effect.runPromise(Stream.runCollect(stream).pipe(Effect.map((c) => [...c])))

/** The faux provider asks for no credential, so any will do. */
const key = () => 'sk-test'

const noFetch: typeof fetch = Object.assign(
  () => Promise.reject(new Error('The faux provider sends no request.')),
  { preconnect: () => {} },
)

const anthropicTarget = {
  api: 'anthropic-messages',
  provider: 'anthropic',
  id: 'claude-a',
  compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
} as const

describe('streaming through pi-ai', () => {
  test('streams deltas, then the parts of the response', async () => {
    const handle = fauxProvider()
    handle.setResponses([fauxAssistantMessage([fauxText('Hello.')])])
    const model = piModel({ provider: handle.provider, model: handle.getModel(), credential: key })
    const events = await collect(model.stream(request([message('Hi')])))
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.text] : []))
    expect(deltas.join('')).toBe('Hello.')
    expect(events.filter((e) => e.type === 'part')).toEqual([
      { type: 'part', part: { type: 'text', text: 'Hello.' } },
    ])
  })

  test('an error that came with no HTTP answer is a ModelFailed with its message, not retryable', async () => {
    // The faux provider sends no request, so no status says a later try may succeed.
    const handle = fauxProvider()
    handle.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Tool schema invalid.' }),
    ])
    const model = piModel({ provider: handle.provider, model: handle.getModel(), credential: key })
    const exit = await Effect.runPromise(
      Effect.flip(Stream.runCollect(model.stream(request([message('Hi')])))),
    )
    expect(exit).toEqual(new ModelFailed({ message: 'Tool schema invalid.', retryable: false }))
  })

  test('a response cut at the output limit fails after its usage, without its truncated call', async () => {
    const handle = fauxProvider()
    handle.setResponses([
      fauxAssistantMessage([fauxText('Writing'), fauxToolCall('echo', { te: 1 }, { id: 'k1' })], {
        stopReason: 'length',
      }),
    ])
    const model = piModel({ provider: handle.provider, model: handle.getModel(), credential: key })
    const events: ModelEvent[] = []
    const failure = await Effect.runPromise(
      Effect.flip(
        Stream.runForEach(model.stream(request([message('Hi')])), (e) =>
          Effect.sync(() => void events.push(e)),
        ),
      ),
    )
    expect(failure).toMatchObject({ _tag: 'ModelCutShort', reason: 'output_limit' })
    expect(events.some((e) => e.type === 'part')).toBe(false)
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(1)
  })

  test('a response a content filter stopped fails with that reason, whatever the provider', async () => {
    // Raw stop reasons as pi-ai passes them on from OpenAI Chat Completions and Responses,
    // Anthropic, Google and Bedrock.
    const reasons = [
      'content_filter',
      'incomplete.content_filter',
      'refusal',
      'SAFETY',
      'IMAGE_SAFETY',
      'guardrail_intervened',
      'content_filtered',
    ]
    for (const rawStopReason of reasons) {
      const handle = fauxProvider()
      const stopped = fauxAssistantMessage('', {
        stopReason: 'error',
        errorMessage: `Provider stopped with: ${rawStopReason}`,
      })
      handle.setResponses([{ ...stopped, rawStopReason }])
      const model = piModel({
        provider: handle.provider,
        model: handle.getModel(),
        credential: key,
      })
      const failure = await Effect.runPromise(
        Effect.flip(Stream.runCollect(model.stream(request([message('Hi')])))),
      )
      expect(failure).toMatchObject({ _tag: 'ModelCutShort', reason: 'content_filter' })
    }
  })

  test('states the context size and the reasoning levels of the model', () => {
    const handle = fauxProvider({ models: [{ id: 'r', reasoning: true, contextWindow: 1234 }] })
    const model = piModel({ provider: handle.provider, model: handle.getModel(), credential: key })
    expect(model.contextSize).toBe(1234)
    expect(model.reasoningLevels).toContain('high')
    expect(
      piModel({
        provider: handle.provider,
        model: handle.getModel(),
        credential: key,
        contextSize: 99,
      }).contextSize,
    ).toBe(99)
  })

  test('sends no reasoning for off or for a model that does not reason', () => {
    const plain = fauxProvider().getModel() as Model<Api>
    expect(piReasoning({ ...plain, reasoning: true }, 'off')).toBeUndefined()
    expect(piReasoning({ ...plain, reasoning: false }, 'high')).toBeUndefined()
    expect(piReasoning({ ...plain, reasoning: true }, 'high')).toBe('high')
  })

  test('refuses an API that cannot send its requests through the given fetch', async () => {
    const handle = fauxProvider()
    const model = piModel({
      provider: handle.provider,
      model: { ...handle.getModel(), api: 'bedrock-converse-stream' },
      credential: key,
      fetch: noFetch,
    })
    const failure = await Effect.runPromise(
      Effect.flip(Stream.runCollect(model.stream(request([message('Hi')])))),
    )
    expect(failure).toBeInstanceOf(ModelFailed)
  })

  test('without a fetch, an API that cannot take one is not refused', async () => {
    const handle = fauxProvider()
    handle.setResponses([fauxAssistantMessage([fauxText('Hello.')])])
    const model = piModel({
      provider: handle.provider,
      model: { ...handle.getModel(), api: 'bedrock-converse-stream' },
      credential: key,
    })
    const events = await collect(model.stream(request([message('Hi')])))
    expect(events.filter((e) => e.type === 'part')).toHaveLength(1)
  })

  test('a credential that cannot be read fails the call, and nothing is sent', async () => {
    const handle = fauxProvider()
    handle.setResponses([fauxAssistantMessage([fauxText('Hello.')])])
    const model = piModel({
      provider: handle.provider,
      model: handle.getModel(),
      credential: async () => {
        throw new Error('signed out')
      },
    })
    const failure = await Effect.runPromise(
      Effect.flip(Stream.runCollect(model.stream(request([message('Hi')])))),
    )
    expect(failure).toMatchObject({ _tag: 'ModelFailed', retryable: false })
    expect(handle.state.callCount).toBe(0)
  })
})

describe('opaque data', () => {
  test('goes back to the model that produced it, never to another', () => {
    const parts = fromPiMessage(
      fauxAssistantMessage([
        { ...fauxThinking('Reading.'), thinkingSignature: 'sig-r' },
        { ...fauxText('Looking.'), textSignature: 'sig-t' },
        { ...fauxToolCall('echo', { text: 'a' }, { id: 'k1' }), thoughtSignature: 'sig-c' },
      ]),
      anthropicTarget,
      request([]),
      false,
    )
    const view = [message('Hi'), ...asView(parts), result('k1', 'a')]
    const same = toPiContext(request(view), anthropicTarget, false)
    const assistant = same.messages.find((m) => m.role === 'assistant')
    expect(assistant?.content).toEqual([
      { type: 'thinking', thinking: 'Reading.', thinkingSignature: 'sig-r' },
      { type: 'text', text: 'Looking.', textSignature: 'sig-t' },
      {
        type: 'toolCall',
        id: 'k1',
        name: 'echo',
        arguments: { text: 'a' },
        thoughtSignature: 'sig-c',
      },
    ])
    const other = toPiContext(request(view), { ...anthropicTarget, id: 'claude-b' }, false)
    expect(other.messages.find((m) => m.role === 'assistant')?.content).toEqual([
      { type: 'text', text: 'Looking.' },
      { type: 'toolCall', id: 'k1', name: 'echo', arguments: { text: 'a' } },
    ])
  })
  test('follows its texts and calls when the harness renames a call or drops an empty text', () => {
    const parts = fromPiMessage(
      fauxAssistantMessage([
        fauxText(''),
        { ...fauxText('Looking.'), textSignature: 'sig-t' },
        { ...fauxToolCall('echo', { text: 'a' }, { id: 'call_0' }), thoughtSignature: 'sig-c' },
      ]),
      anthropicTarget,
      request([]),
      false,
    )
    // The harness renames a call identifier the conversation already holds.
    const renamed = parts.map((p) => (p.type === 'tool_call' ? { ...p, callId: 'h1' } : p))
    const view = [message('Hi'), ...asView(renamed), result('h1', 'a')]
    const context = toPiContext(request(view), anthropicTarget, false)
    expect(context.messages.find((m) => m.role === 'assistant')?.content).toEqual([
      { type: 'text', text: 'Looking.', textSignature: 'sig-t' },
      {
        type: 'toolCall',
        id: 'h1',
        name: 'echo',
        arguments: { text: 'a' },
        thoughtSignature: 'sig-c',
      },
    ])
  })
})

describe('native on-demand tool loading', () => {
  const found = JSON.stringify([
    {
      name: 'weather',
      description: 'Weather.',
      inputSchema: { type: 'object' },
      modes: ['awaited', 'background'],
    },
  ])

  test('is used only where pi-ai sends added tools natively', () => {
    expect(nativeToolLoading(anthropicTarget)).toBe(true)
    expect(
      nativeToolLoading({ ...anthropicTarget, compat: { supportsMidConvoToolChanges: true } }),
    ).toBe(false)
    expect(nativeToolLoading({ ...anthropicTarget, api: 'mistral-conversations' })).toBe(false)
  })

  test('adds the tools a search found, and turns a direct call into call_tool and back', () => {
    const search = asView([
      { type: 'tool_call', callId: 's1', tool: SEARCH_TOOL.name, input: { query: 'weather' } },
    ])
    const first = [message('Weather?'), ...search, result('s1', found)]
    const before = toPiContext(request(first, true), anthropicTarget, true)
    const update = before.messages.at(-1) as Extract<Message, { role: 'system' }>
    expect(update.role).toBe('system')
    expect(update.toolsAdded?.map((t) => t.name)).toEqual(['weather'])

    const parts = fromPiMessage(
      fauxAssistantMessage(
        fauxToolCall('weather', { city: 'Paris', background: true }, { id: 'w1' }),
      ),
      anthropicTarget,
      request(first, true),
      true,
    )
    expect(parts[0]).toEqual({
      type: 'tool_call',
      callId: 'w1',
      tool: CALL_TOOL.name,
      input: { name: 'weather', input: { city: 'Paris' }, background: true },
    })

    const second = [...first, ...asView(parts), result('w1', 'Sunny.')]
    const after = toPiContext(request(second, true), anthropicTarget, true)
    // The request grows only at its end, so the provider's prompt cache holds.
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages)
    const call = after.messages[before.messages.length] as Extract<Message, { role: 'assistant' }>
    expect(call.content).toEqual([
      {
        type: 'toolCall',
        id: 'w1',
        name: 'weather',
        arguments: { city: 'Paris', background: true },
      },
    ])
    expect(after.messages.at(-1)).toMatchObject({ role: 'toolResult', toolName: 'weather' })
  })

  test('changes nothing where the provider has no native loading', () => {
    const search = asView([
      { type: 'tool_call', callId: 's1', tool: SEARCH_TOOL.name, input: { query: 'weather' } },
    ])
    const context = toPiContext(
      request([message('Weather?'), ...search, result('s1', found)], true),
      anthropicTarget,
      false,
    )
    expect(context.messages.some((m) => m.role === 'system')).toBe(false)
    const parts = fromPiMessage(
      fauxAssistantMessage(fauxToolCall('weather', {}, { id: 'w1' })),
      anthropicTarget,
      request([], true),
      false,
    )
    expect(parts[0]).toMatchObject({ tool: 'weather' })
  })
})

const weatherFound = JSON.stringify([
  {
    name: 'weather',
    description: 'Weather.',
    inputSchema: { type: 'object' },
    modes: ['awaited'],
  },
])

/** An Anthropic Messages stream that answers with one text block. */
function anthropicAnswer(text: string): Response {
  const events: [string, unknown][] = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
  const body = events
    .map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** A port on the Anthropic API whose requests all get `answer`. */
const anthropicPort = (answer: () => Promise<Response>) => {
  const provider = anthropicProvider()
  const model = provider.getModels().find((m) => m.id === 'claude-sonnet-5-5')
  if (!model) throw new Error('claude-sonnet-5-5 is missing from the pi-ai catalog.')
  const fetchFake = Object.assign(answer, { preconnect: () => {} }) as typeof fetch
  return piModel({ provider, model, credential: key, fetch: fetchFake })
}
const failureOf = (port: ReturnType<typeof piModel>) =>
  Effect.runPromise(Effect.flip(Stream.runCollect(port.stream(request([message('Hi')])))))
const refusal = (status: number, type: string) =>
  new Response(JSON.stringify({ type: 'error', error: { type, message: type } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('on the Anthropic API', () => {
  test('sends through the given fetch, with the credential read for the call, and loads tools natively', async () => {
    const provider = anthropicProvider()
    const model = provider.getModels().find((m) => m.id === 'claude-sonnet-5-5')
    if (!model) throw new Error('claude-sonnet-5-5 is missing from the pi-ai catalog.')
    const sent: { headers: Headers; body: { messages: unknown[]; tools: { name: string }[] } }[] =
      []
    const fetchFake = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        sent.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
        return anthropicAnswer('Sunny.')
      },
      { preconnect: () => {} },
    ) as typeof fetch
    const asked: string[] = []
    const port = piModel({
      provider,
      model,
      credential: (name) => {
        asked.push(name)
        return 'sk-ant-api03-real'
      },
      fetch: fetchFake,
    })
    const search = asView([
      { type: 'tool_call', callId: 's1', tool: SEARCH_TOOL.name, input: { query: 'weather' } },
    ])
    const view = [message('Weather?'), ...search, result('s1', weatherFound)]
    const events = await collect(port.stream(request(view, true)))
    expect(events.filter((e) => e.type === 'part')).toEqual([
      { type: 'part', part: { type: 'text', text: 'Sunny.' } },
    ])
    expect(events.filter((e) => e.type === 'usage')).toEqual([
      { type: 'usage', usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0 } },
    ])
    const [request0] = sent
    expect(asked).toEqual(['anthropic'])
    expect(request0?.headers.get('x-api-key')).toBe('sk-ant-api03-real')
    expect(request0?.body.tools.map((t) => t.name)).toContain(SEARCH_TOOL.name)
    expect(JSON.stringify(request0?.body.messages)).toContain('tool_addition')
  })

  test('an HTTP refusal gives its status, and says whether a later try may succeed', async () => {
    const cases = [
      [400, 'invalid_request_error', false],
      [401, 'authentication_error', false],
      [408, 'timeout_error', true],
      [409, 'conflict_error', true],
      [425, 'too_early', true],
      [429, 'rate_limit_error', true],
      [500, 'api_error', true],
      [529, 'overloaded_error', true],
    ] as const
    for (const [status, type, retryable] of cases) {
      const failure = await failureOf(anthropicPort(async () => refusal(status, type)))
      expect(failure).toMatchObject({ _tag: 'ModelFailed', status, retryable })
    }
  })

  test('a provider that cannot be reached is a retryable failure, with no status', async () => {
    const failure = await failureOf(
      anthropicPort(() => Promise.reject(new TypeError('fetch failed'))),
    )
    expect(failure).toMatchObject({ _tag: 'ModelFailed', retryable: true })
    expect(failure).not.toHaveProperty('status')
  })

  test('a subscription token goes to pi-ai as such, so it signs the request as a subscription', async () => {
    const provider = anthropicProvider()
    const model = provider.getModels().find((m) => m.id === 'claude-sonnet-5-5')
    if (!model) throw new Error('claude-sonnet-5-5 is missing from the pi-ai catalog.')
    const headers: Headers[] = []
    const fetchFake = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        headers.push(new Headers(init?.headers))
        return anthropicAnswer('Hi.')
      },
      { preconnect: () => {} },
    ) as typeof fetch
    const port = piModel({
      provider,
      model,
      credential: () => 'sk-ant-oat01-subscription',
      fetch: fetchFake,
    })
    await collect(port.stream(request([message('Hi')])))
    expect(headers[0]?.get('authorization')).toBe('Bearer sk-ant-oat01-subscription')
    expect(headers[0]?.get('x-api-key')).toBeNull()
  })
})

/**
 * The faux provider estimates the tokens of each response; this one reports the counts of the
 * conformance scenario instead, as a real provider reports its own.
 */
function counting(provider: ReturnType<typeof fauxProvider>['provider']) {
  const { input, output, cacheRead, cacheWrite } = CONFORMANCE_USAGE
  const usage = { input, output, cacheRead, cacheWrite, totalTokens: 15 }
  return {
    streamSimple: ((...args: Parameters<typeof provider.streamSimple>) =>
      (async function* () {
        for await (const event of provider.streamSimple(...args)) {
          yield event.type === 'done'
            ? {
                ...event,
                message: { ...event.message, usage: { ...event.message.usage, ...usage } },
              }
            : event
        }
      })()) as unknown as typeof provider.streamSimple,
  }
}

runSuite(
  modelConformance('piModel', (scenario) => {
    // A slow stream, so that the endless text never ends before the request is cancelled.
    const handle = fauxProvider(scenario === 'endless' ? { tokensPerSecond: 20 } : {})
    handle.setResponses([
      {
        text: fauxAssistantMessage([fauxText('Hello.')]),
        tool_call: fauxAssistantMessage([fauxToolCall('echo', { text: 'hi' }, { id: 'k1' })], {
          stopReason: 'toolUse',
        }),
        failure: fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Bad request.' }),
        cut_short: fauxAssistantMessage([fauxToolCall('echo', { te: 1 }, { id: 'k1' })], {
          stopReason: 'length',
        }),
        endless: fauxAssistantMessage([fauxText('word '.repeat(100_000))]),
      }[scenario],
    ])
    const provider = scenario === 'text' ? counting(handle.provider) : handle.provider
    return piModel({ provider, model: handle.getModel(), credential: key })
  }),
  { describe, test },
)

/** A `fetch` that records each request and answers it with `answer`. */
function recording(answer: () => Response) {
  const sent: { url: string; headers: Headers }[] = []
  const fetchFake = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), headers: new Headers(init?.headers) })
      return answer()
    },
    { preconnect: () => {} },
  ) as typeof fetch
  return { sent, fetch: fetchFake }
}

describe('subscriptions signed in through pi-ai', () => {
  const signedIn = { type: 'oauth', refresh: 'r', expires: 0 } as const

  test('a GitHub Copilot sign-in sends to the address its token names, with the token', async () => {
    const provider = githubCopilotProvider()
    const model = provider.getModels().find((m) => m.api === 'anthropic-messages')
    if (!model || !provider.auth.oauth) throw new Error('pi-ai lists no Copilot Claude model.')
    const oauth = provider.auth.oauth
    const access = 'tid=1;proxy-ep=proxy.business.githubcopilot.com;exp=1'
    const { sent, fetch: fetchFake } = recording(() => anthropicAnswer('Hi.'))
    const port = piModel({
      provider,
      model,
      credential: () => oauth.toAuth({ ...signedIn, access }),
      fetch: fetchFake,
    })
    await collect(port.stream(request([message('Hi')])))
    expect(new URL(sent[0]?.url ?? '').host).toBe('api.business.githubcopilot.com')
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${access}`)
  })

  test('a Kimi Code sign-in, which gives a header and no key, signs the request with it', async () => {
    const provider = kimiCodingProvider()
    const model = provider.getModels()[0]
    if (!model || !provider.auth.oauth) throw new Error('pi-ai lists no Kimi Code model.')
    const oauth = provider.auth.oauth
    const { sent, fetch: fetchFake } = recording(() => refusal(400, 'invalid_request_error'))
    const port = piModel({
      provider,
      model,
      credential: () => oauth.toAuth({ ...signedIn, access: 'kimi-access' }),
      fetch: fetchFake,
    })
    await failureOf(port)
    expect(sent[0]?.headers.get('authorization')).toBe('Bearer kimi-access')
  })

  test('OpenAI Codex sends through the given fetch, never over a WebSocket', async () => {
    const provider = openaiCodexProvider()
    const model = provider.getModels()[0]
    if (!model) throw new Error('pi-ai lists no OpenAI Codex model.')
    const sockets: unknown[] = []
    const original = globalThis.WebSocket
    // A WebSocket would leave the test for the real service, so one is recorded and refused.
    globalThis.WebSocket = function refused(url: unknown) {
      sockets.push(url)
      throw new Error('No WebSocket in this test.')
    } as unknown as typeof WebSocket
    try {
      const { sent, fetch: fetchFake } = recording(() => refusal(401, 'unauthorized'))
      // A ChatGPT token names its account, which pi-ai reads before sending.
      const payload = btoa(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } }),
      )
      const port = piModel({
        provider,
        model,
        credential: () => `header.${payload}.signature`,
        fetch: fetchFake,
      })
      const failure = await failureOf(port)
      expect(failure).toMatchObject({ _tag: 'ModelFailed', status: 401, retryable: false })
      expect(sent.length).toBeGreaterThan(0)
      expect(sockets).toEqual([])
    } finally {
      globalThis.WebSocket = original
    }
  })
})

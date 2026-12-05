import { describe, expect, test } from 'bun:test'
import { Effect, Exit, Fiber, Stream } from 'effect'

import {
  createHarness,
  type HarnessEvent,
  memoryJournal,
  ModelCutShort,
  ModelFailed,
  type ModelRequest,
  permissionsFromPromise,
  type SendFailed,
  toolsFromPromise,
} from '@workers-intelligence-commons/harness'
import { modelConformance, runSuite } from '@workers-intelligence-commons/testing'

import {
  openResponsesModel,
  type OpenResponsesModelOptions,
} from '@workers-intelligence-commons/model-compat'

type Call = { url: string; init: RequestInit }

const sse = (events: unknown[], tail = '') =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + tail

const body = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      // Split mid-event so the adapter has to buffer across chunks.
      const bytes = new TextEncoder().encode(text)
      const half = Math.floor(bytes.length / 2)
      controller.enqueue(bytes.slice(0, half))
      controller.enqueue(bytes.slice(half))
      controller.close()
    },
  })

const streamResponse = (events: unknown[], tail = '') =>
  new Response(body(sse(events, tail)), { headers: { 'content-type': 'text/event-stream' } })

const completed = (output: unknown[], usage?: unknown) => ({
  type: 'response.completed',
  response: { output, ...(usage ? { usage } : {}) },
})

const message = (text: string) => ({
  type: 'message',
  content: [{ type: 'output_text', text }],
})

/** A fetch that answers each call with the next response of `answers`. */
function fakeFetch(answers: (() => Response | Promise<Response>)[]) {
  const calls: Call[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const answer = answers[calls.length - 1]
    if (!answer) throw new Error('no answer left')
    return answer()
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const request: ModelRequest = {
  conversationId: 'c1',
  instructions: 'Be brief.',
  tools: [],
  view: [],
  toolSearch: false,
}

function model(fetch: typeof globalThis.fetch, options: Partial<OpenResponsesModelOptions> = {}) {
  return openResponsesModel({
    baseUrl: 'http://serving.test/v1/',
    model: 'small',
    fetch,
    contextSize: 32_000,
    reasoningLevels: ['off', 'low', 'high'],
    retryDelayMs: 1,
    ...options,
  })
}

const run = (port: ReturnType<typeof model>, r: ModelRequest = request) =>
  Effect.runPromise(Effect.exit(Stream.runCollect(port.stream(r))))

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  const error = exit.cause.reasons.find((r) => r._tag === 'Fail')
  return error && 'error' in error ? error.error : undefined
}

describe('openResponsesModel', () => {
  test('states the context size and levels it was given', () => {
    const port = model(fakeFetch([]).fetch)
    expect(port.contextSize).toBe(32_000)
    expect(port.reasoningLevels).toEqual(['off', 'low', 'high'])
  })

  test('posts one stateless request through the given fetch, with no credentials of its own', async () => {
    const { fetch, calls } = fakeFetch([() => streamResponse([completed([message('hi')])])])
    await run(model(fetch), { ...request, reasoning: 'high' })
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.url).toBe('http://serving.test/v1/responses')
    expect(call.init.method).toBe('POST')
    expect(call.init.headers).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
    })
    const sent = JSON.parse(call.init.body as string)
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
      () =>
        streamResponse(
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
    const exit = await run(model(fetch, { provider: 'mine' }))
    expect(Exit.isSuccess(exit) && exit.value).toEqual([
      { type: 'reasoning_delta', text: 'thinking' },
      { type: 'text_delta', text: 'Hel' },
      { type: 'text_delta', text: 'lo' },
      {
        type: 'part',
        part: {
          type: 'reasoning',
          text: 'thinking',
          opaque: {
            provider: 'mine',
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
      () =>
        streamResponse([
          completed([message('done')]),
          { type: 'response.output_text.delta', delta: 'late' },
        ]),
    ])
    const exit = await run(model(fetch))
    expect(Exit.isSuccess(exit) && exit.value).toEqual([
      { type: 'part', part: { type: 'text', text: 'done' } },
    ])
  })

  test('reports the usage of each response as an event, the cached tokens apart', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse([
          completed([message('ok')], {
            input_tokens: 100,
            output_tokens: 7,
            input_tokens_details: { cached_tokens: 60 },
          }),
        ]),
    ])
    const exit = await run(model(fetch))
    expect(Exit.isSuccess(exit) && exit.value).toEqual([
      { type: 'part', part: { type: 'text', text: 'ok' } },
      { type: 'usage', usage: { input: 40, output: 7, cacheRead: 60, cacheWrite: 0 } },
    ])
  })

  test('a response cut at the output limit fails after its usage, without its parts', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse([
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
    const events: unknown[] = []
    const exit = await Effect.runPromiseExit(
      Stream.runForEach(model(fetch).stream(request), (e) => Effect.sync(() => events.push(e))),
    )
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
      () =>
        streamResponse([
          {
            type: 'response.incomplete',
            response: { incomplete_details: { reason: 'content_filter' }, output: [] },
          },
        ]),
    ])
    expect(failureOf(await run(model(fetch)))).toMatchObject({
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
      () => streamResponse([completed([message('ok')])]),
    ])
    const exit = await run(model(fetch))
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
    const exit = await run(model(fetch, { retries: 2 }))
    expect(calls).toHaveLength(3)
    expect(failureOf(exit)).toEqual(
      new ModelFailed({ message: 'slow down', status: 429, code: 'rate', retryable: true }),
    )
  })

  test('does not retry a refusal', async () => {
    const { fetch, calls } = fakeFetch([() => new Response('bad body', { status: 400 })])
    const exit = await run(model(fetch))
    expect(calls).toHaveLength(1)
    expect(failureOf(exit)).toEqual(
      new ModelFailed({ message: 'bad body', status: 400, retryable: false }),
    )
  })

  test('refuses a tool name the specification forbids, without calling the service', async () => {
    const { fetch, calls } = fakeFetch([])
    const exit = await run(model(fetch), {
      ...request,
      tools: [{ name: 'bad name', description: '', inputSchema: {}, modes: ['awaited'] }],
    })
    expect(calls).toHaveLength(0)
    expect(failureOf(exit)).toBeInstanceOf(ModelFailed)
  })

  test('fails when the service reports a failed response', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse([
          { type: 'response.output_text.delta', delta: 'par' },
          {
            type: 'response.failed',
            response: { error: { code: 'server_error', message: 'it broke' } },
          },
        ]),
    ])
    const exit = await run(model(fetch))
    expect(failureOf(exit)).toEqual(
      new ModelFailed({ message: 'it broke', code: 'server_error', retryable: true }),
    )
  })

  test('a failed response reports its usage before it fails', async () => {
    const { fetch } = fakeFetch([
      () =>
        streamResponse([
          {
            type: 'response.failed',
            response: {
              error: { code: 'server_error', message: 'it broke' },
              usage: { input_tokens: 12, output_tokens: 3 },
            },
          },
        ]),
    ])
    const events: unknown[] = []
    const exit = await Effect.runPromiseExit(
      Stream.runForEach(model(fetch).stream(request), (e) => Effect.sync(() => events.push(e))),
    )
    expect(events).toEqual([
      { type: 'usage', usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 } },
    ])
    expect(failureOf(exit)).toMatchObject({ _tag: 'ModelFailed', code: 'server_error' })
  })

  test('fails when the stream ends without a final response', async () => {
    const { fetch } = fakeFetch([
      () => streamResponse([{ type: 'response.output_text.delta', delta: 'cut' }]),
    ])
    const exit = await run(model(fetch))
    expect(failureOf(exit)).toEqual(
      new ModelFailed({
        message: 'The model stream stopped without a final response.',
        retryable: true,
      }),
    )
  })

  test('fails on an event that is not JSON', async () => {
    const { fetch } = fakeFetch([() => new Response(body('data: {not json\n\n'), { headers: {} })])
    expect(failureOf(await run(model(fetch)))).toBeInstanceOf(ModelFailed)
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
    const fiber = Effect.runFork(Stream.runCollect(model(fetch).stream(request)))
    await Bun.sleep(5)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(aborted).toBe(true)
  })
})

describe('openResponsesModel inside the harness', () => {
  test('a turn is written to the journal from the streamed parts', async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        streamResponse([
          { type: 'response.output_text.delta', delta: 'Hi' },
          completed([message('Hi there')]),
        ]),
    ])
    const journal = memoryJournal()
    const harness = createHarness({
      model: model(fetch),
      tools: toolsFromPromise({
        list: () => [],
        run: async () => ({ type: 'done', output: [] }),
      }),
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal,
    })
    const events: (HarnessEvent | SendFailed)[] = []
    for await (const event of harness.send('c1', {
      type: 'message',
      parts: [{ type: 'text', text: 'Hello' }],
      at: '2026-01-01T00:00:00.000Z',
    })) {
      events.push(event)
    }
    expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(events).toContainEqual({ type: 'text_delta', text: 'Hi' })
    const sent = JSON.parse(calls[0]!.init.body as string)
    expect(sent.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    ])
    expect(journal.items('c1').some((i) => i.kind === 'text' && i.text === 'Hi there')).toBe(true)
  })
})

/** A provider that streams deltas without end, until the request is cancelled. */
const endless = () => {
  const delta = new TextEncoder().encode(
    sse([{ type: 'response.output_text.delta', delta: 'more ' }]),
  )
  return new Response(new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(delta) }), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

runSuite(
  modelConformance('openResponsesModel', (scenario) => {
    const answer = {
      text: () =>
        streamResponse([
          { type: 'response.output_text.delta', delta: 'Hel' },
          { type: 'response.output_text.delta', delta: 'lo.' },
          completed([message('Hello.')], {
            input_tokens: 12,
            output_tokens: 3,
            input_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
          }),
        ]),
      tool_call: () =>
        streamResponse([
          completed([
            { type: 'function_call', call_id: 'k1', name: 'echo', arguments: '{"text":"hi"}' },
          ]),
        ]),
      failure: () => new Response('{"error":{"message":"Bad request."}}', { status: 400 }),
      cut_short: () =>
        streamResponse([
          {
            type: 'response.incomplete',
            response: {
              incomplete_details: { reason: 'max_output_tokens' },
              output: [{ type: 'function_call', call_id: 'k1', name: 'echo', arguments: '{"te' }],
            },
          },
        ]),
      endless,
    }[scenario]
    return model(fakeFetch([answer]).fetch)
  }),
  { describe, test },
)

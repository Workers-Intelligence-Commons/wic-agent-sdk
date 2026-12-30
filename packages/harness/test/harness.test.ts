// `send` end to end, through the public entry point, with a scripted model, real decision logic and
// the in-memory journal. The scripted model stands in for a provider: what a real adapter does with
// a request is left to the adapters' own tests.

import { describe, expect, test } from 'bun:test'
import { Effect, Stream } from 'effect'

import {
  type AssistantPart,
  combineTools,
  createHarness,
  type HarnessEvent,
  type HarnessOptions,
  type Input,
  type InputBody,
  type Item,
  type ItemOf,
  JournalConflict,
  JournalFailed,
  journalFromPromise,
  journalViolations,
  memoryJournal,
  ModelCutShort,
  ModelFailed,
  modelFromPromise,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
  type ModelUsage,
  type PermissionAnswer,
  type PermissionRequest,
  permissionsFromPromise,
  replay,
  type SendFailed,
  ToolFailed,
  type ToolRequest,
  type ToolRun,
  toolsFromPromise,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'

import { CHARS_PER_TOKEN, closestReasoning, RESPONSE_SHARE } from '../src/fit.ts'
import { openCalls } from '../src/state.ts'
import { viewSize } from '../src/view.ts'

/** Characters a request may take, by the harness's estimate, out of a context of `tokens`. */
const requestChars = (tokens: number) => Math.floor(tokens * CHARS_PER_TOKEN * (1 - RESPONSE_SHARE))

/**
 * A response, a refusal by the provider, or a response cut short after streaming `parts`; `usage`
 * is sent before the stream ends or fails.
 */
type Answer = (
  | AssistantPart[]
  | { error: string; status?: number; retryable?: boolean }
  | { cutShort: ModelCutShort['reason']; parts: AssistantPart[] }
) & { usage?: ModelUsage }
type Script = (request: ModelRequest, n: number) => Answer

const echo: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  modes: ['awaited'],
  annotations: { readOnlyHint: true },
  meta: { origin: 'plain' },
}
const job: ToolSpec = {
  name: 'job',
  description: 'A long job.',
  inputSchema: { type: 'object', properties: {} },
  modes: ['background'],
}

const say = (text: string): AssistantPart[] => [{ type: 'text', text }]
const call = (callId: string, tool: string, input: unknown = {}): AssistantPart[] => [
  { type: 'tool_call', callId, tool, input },
]
const hello: InputBody = { type: 'message', parts: [{ type: 'text', text: 'Hello' }] }
const kinds = (items: readonly Item[]) => items.map((i) => i.kind)
const last = <K extends Item['kind']>(items: readonly Item[], kind: K) =>
  items.findLast((i) => i.kind === kind) as ItemOf<K> | undefined
const textOf = (item: { output: { type: string; text?: string }[] } | undefined) =>
  (item?.output ?? []).map((p) => p.text ?? '').join('')

/** A model that answers from a script, streaming each text part as two deltas first. */
function scriptedModel(script: Script, requests: ModelRequest[], contextSize = 100_000): ModelPort {
  let n = 0
  return {
    contextSize,
    reasoningLevels: ['off', 'low', 'high'],
    stream: (request) =>
      Stream.suspend((): Stream.Stream<ModelEvent, ModelFailed | ModelCutShort> => {
        requests.push(request)
        const answer = script(request, n++)
        const usage: ModelEvent[] = answer.usage ? [{ type: 'usage', usage: answer.usage }] : []
        if ('error' in answer) {
          const { error, status, retryable } = answer
          const failure = new ModelFailed({
            message: error,
            retryable: retryable ?? false,
            ...(status !== undefined ? { status } : {}),
          })
          return Stream.concat(Stream.fromIterable(usage), Stream.fail(failure))
        }
        if ('cutShort' in answer) {
          const failure = new ModelCutShort({ reason: answer.cutShort, message: 'Cut.' })
          const parts = answer.parts.map((part): ModelEvent => ({ type: 'part', part }))
          return Stream.concat(Stream.fromIterable([...parts, ...usage]), Stream.fail(failure))
        }
        return Stream.fromIterable([
          ...answer.flatMap((part): ModelEvent[] =>
            part.type === 'text'
              ? [
                  { type: 'text_delta', text: part.text.slice(0, 2) },
                  { type: 'text_delta', text: part.text.slice(2) },
                  { type: 'part', part },
                ]
              : [{ type: 'part', part }],
          ),
          ...usage,
        ])
      }),
  }
}

/** An input body, with what an application may add to it; the world gives the time otherwise. */
type Extra = InputBody & Partial<Pick<Input, 'at' | 'key' | 'opening'>>

type World = {
  model: Script
  permission?: (request: PermissionRequest) => PermissionAnswer
  tool?: (request: ToolRequest) => ToolRun
  tools?: ToolSpec[]
  contextSize?: number
  options?: Partial<HarnessOptions>
}

function world(w: World) {
  const journal = memoryJournal()
  const requests: ModelRequest[] = []
  const permissionRequests: PermissionRequest[] = []
  const runs: ToolRequest[] = []
  const harness = createHarness({
    instructions: 'Be brief.',
    model: scriptedModel(w.model, requests, w.contextSize),
    tools: toolsFromPromise({
      list: () => w.tools ?? [echo, job],
      run: async (request) => {
        runs.push(request)
        return w.tool?.(request) ?? { type: 'done', output: [{ type: 'text', text: 'ok' }] }
      },
    }),
    permissions: permissionsFromPromise({
      check: (request) => {
        permissionRequests.push(request)
        return w.permission?.(request) ?? { answer: 'allow', decidedBy: 'test' }
      },
    }),
    journal,
    ...w.options,
  })
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const input = (body: Extra): Input => ({
    at: new Date((clock += 1000)).toISOString(),
    ...body,
  })
  const sendTo = async (conversationId: string, body: Extra) => {
    const events: (HarnessEvent | SendFailed)[] = []
    for await (const event of harness.send(conversationId, input(body))) events.push(event)
    return events
  }
  const send = (body: Extra) => sendTo('c1', body)
  return {
    harness,
    journal,
    requests,
    permissionRequests,
    runs,
    input,
    send,
    sendTo,
    items: () => journal.items('c1'),
  }
}

/** Tokens a scripted response reports, told apart by its output count. */
const usage = (output: number): ModelUsage => ({
  input: 100,
  output,
  cacheRead: 40,
  cacheWrite: 10,
})

const finalOf = (events: readonly (HarnessEvent | SendFailed)[]) => events.at(-1)
const written = (events: readonly (HarnessEvent | SendFailed)[]) =>
  events.flatMap((e) => (e.type === 'item' ? [e.item] : []))

/** Outside compaction, request n + 1 starts with request n, and the tool list never changes. */
function expectCacheHolds(requests: readonly ModelRequest[]) {
  for (let n = 1; n < requests.length; n++) {
    const before = requests[n - 1] as ModelRequest
    const after = requests[n] as ModelRequest
    const compacted =
      after.view[0]?.kind === 'summary' && !Bun.deepEquals(after.view[0], before.view[0])
    if (compacted) continue
    expect(after.view.slice(0, before.view.length)).toEqual([...before.view])
    expect(after.tools).toEqual(before.tools)
    expect(after.instructions).toBe(before.instructions)
  }
}

describe('send', () => {
  test('runs a whole turn: model, permission, tool, model, then a final state', async () => {
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo', { text: 'x' }) : say('Done')),
    })
    const events = await w.send({ ...hello, reasoning: 'medium' })

    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(kinds(w.items())).toEqual([
      'opened',
      'message',
      'tool_call',
      'permission',
      'tool_result',
      'text',
    ])
    // Every item reaches the application, and only once the journal holds it.
    expect(written(events)).toEqual(w.items())
    expect(
      events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text),
    ).toEqual(['Do', 'ne'])
    expect(journalViolations(w.items())).toEqual([])

    expect(w.permissionRequests).toEqual([
      {
        conversationId: 'c1',
        callId: 'k1',
        tool: 'echo',
        input: { text: 'x' },
        mode: 'awaited',
        annotations: { readOnlyHint: true },
        meta: { origin: 'plain' },
        trust: 'owner',
        at: w.items()[1]?.at as string,
      },
    ])
    expect(w.runs).toEqual([
      {
        conversationId: 'c1',
        callId: 'k1',
        tool: 'echo',
        input: { text: 'x' },
        mode: 'awaited',
        at: w.items()[1]?.at as string,
      },
    ])
    expect(w.requests).toHaveLength(2)
    expect(w.requests[1]?.view.at(-1)).toMatchObject({ kind: 'tool_result', callId: 'k1' })
    // `medium` is not offered by this model: the closest level, the lower one on a tie, is used.
    expect(w.requests.map((r) => r.reasoning)).toEqual(['low', 'low'])
    expect(w.requests[0]?.instructions).toBe('Be brief.')
    expectCacheHolds(w.requests)
  })

  test('keeps nothing between calls: a second harness on the same journal goes on', async () => {
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Done')),
      permission: () => ({ answer: 'pending' }),
    })
    await w.send(hello)
    const other = createHarness({
      model: scriptedModel(() => say('Done'), []),
      tools: toolsFromPromise({ list: () => [echo, job], run: async () => ({ type: 'running' }) }),
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal: w.journal,
      instructions: 'Be brief.',
    })
    const events: (HarnessEvent | SendFailed)[] = []
    const decision = w.input({
      type: 'permission',
      callId: 'k1',
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    for await (const event of other.send('c1', decision)) events.push(event)
    expect(kinds(written(events))).toEqual(['permission', 'tool_running'])
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'waiting', callIds: ['k1'] } })
  })

  test('a model failure is written, reported, and asks to be called back', async () => {
    const w = world({ model: () => ({ error: '503' }) })
    const events = await w.send(hello)
    expect(last(w.items(), 'model_failed')?.error).toBe('503')
    expect(events).toContainEqual({
      type: 'port_failure',
      failure: new ModelFailed({ message: '503', retryable: false }),
    })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'call_back' } })
  })

  test('the usage of each response is written on its last item, and never reaches the model', async () => {
    const w = world({
      model: (_, n) =>
        Object.assign(n === 0 ? [...say('Looking'), ...call('k1', 'echo')] : say('Done'), {
          usage: usage(n + 1),
        }),
    })
    await w.send(hello)
    const counted = w.items().flatMap((i) => ('usage' in i ? [[i.kind, i.usage]] : []))
    expect(counted).toEqual([
      ['tool_call', usage(1)],
      ['text', usage(2)],
    ])
    for (const request of w.requests) {
      for (const entry of request.view) expect('usage' in entry).toBe(false)
    }
  })

  test('a model failure keeps its status, its retryability and the tokens it spent', async () => {
    const spent: ModelUsage = { input: 50, output: 0, cacheRead: 0, cacheWrite: 0 }
    const w = world({
      model: () => ({ error: 'slow down', status: 429, retryable: true, usage: spent }),
    })
    const events = await w.send(hello)
    expect(events).toContainEqual({
      type: 'port_failure',
      failure: new ModelFailed({ message: 'slow down', status: 429, retryable: true }),
    })
    // A replay tells a rate limit from a bad request by the journal alone.
    expect(last(replay(w.items()).items, 'model_failed')).toMatchObject({
      error: 'slow down',
      failure: { _tag: 'ModelFailed', status: 429, retryable: true },
      usage: spent,
    })
  })

  test('a response cut short writes none of its parts, so a truncated call never runs', async () => {
    const w = world({
      model: () => ({ cutShort: 'output_limit', parts: call('k1', 'echo', { text: 'tru' }) }),
    })
    const events = await w.send(hello)
    expect(kinds(w.items())).toEqual(['opened', 'message', 'model_failed'])
    expect(last(w.items(), 'model_failed')?.failure).toEqual({
      _tag: 'ModelCutShort',
      reason: 'output_limit',
    })
    expect(w.runs).toEqual([])
    expect(events).toContainEqual({
      type: 'port_failure',
      failure: new ModelCutShort({ reason: 'output_limit', message: 'Cut.' }),
    })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'call_back' } })
  })

  test('a tool adapter that throws gives the model an error result and keeps the cause', async () => {
    const boom = new Error('boom')
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Sorry')),
      tool: () => {
        throw boom
      },
    })
    const events = await w.send(hello)
    const failure = events.find((e) => e.type === 'port_failure')
    expect(failure).toMatchObject({
      callId: 'k1',
      failure: { _tag: 'AdapterCrashed', port: 'tools', cause: boom },
    })
    const result = last(w.items(), 'tool_result')
    expect(result?.isError).toBe(true)
    expect(textOf(result)).toContain('crashed')
    expect(last(w.items(), 'text')?.text).toBe('Sorry')
  })

  test('a known failure rejected by a promise adapter stays that failure, even as a plain object', async () => {
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Sorry')),
      tool: () => {
        throw { _tag: 'ToolFailed', message: 'disk full' }
      },
    })
    const events = await w.send(hello)
    const failure = events.find((e) => e.type === 'port_failure') as { failure: unknown }
    expect(failure.failure).toBeInstanceOf(ToolFailed)
    expect(failure.failure).toMatchObject({ message: 'disk full' })
    expect(textOf(last(w.items(), 'tool_result'))).toContain('disk full')
  })

  test('an input for a call the journal does not hold fails as a value and writes nothing', async () => {
    const w = world({ model: () => say('Hi') })
    await w.send(hello)
    const before = w.items()
    const events = await w.send({ type: 'tool_outcome', callId: 'nope', output: [] })
    expect(events).toEqual([
      { type: 'failed', failure: expect.objectContaining({ _tag: 'UnknownCall', callId: 'nope' }) },
    ])
    expect(w.items()).toEqual(before)
  })
})

describe('replay', () => {
  test('rebuilds the same state from the journal, without calling the model or a tool', async () => {
    const w = world({
      model: (_, n) =>
        [say('Hi'), call('k1', 'echo'), call('k2', 'job'), say('Done')][n % 4] as Answer,
    })
    await w.send(hello)
    await w.send({ type: 'message', parts: [{ type: 'text', text: 'Again' }] })
    const events = await w.send({ type: 'message', parts: [{ type: 'text', text: 'Background' }] })
    const calls = [w.requests.length, w.runs.length, w.permissionRequests.length]

    const state = await w.harness.replay('c1')
    if ('_tag' in state) throw new Error(`replay failed: ${state._tag}`)
    // What the turn reported agrees with the state rebuilt from the journal alone.
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(openCalls(state)).toEqual([])
    expect(state.calls.map((c) => [c.callId, c.mode, c.result, c.outcome])).toEqual([
      ['k1', 'awaited', 'final', false],
      ['k2', 'background', 'receipt', true],
    ])
    expect(state.lastId).toBe(w.items().at(-1)?.id ?? null)
    expect(state.needsAnswer).toBe(false)
    expect(state.opened?.instructions).toBe('Be brief.')
    const rebuilt = replay(w.items())
    // Both entry points rebuild with the same function as the one exported.
    expect(state).toEqual(rebuilt)
    expect(replay(JSON.parse(JSON.stringify(w.items())) as Item[])).toEqual(rebuilt)
    expect(await Effect.runPromise(w.harness.effect.replay('c1'))).toEqual(rebuilt)
    expect([w.requests.length, w.runs.length, w.permissionRequests.length]).toEqual(calls)
  })
})

const item = (id: string): Item => ({ id, at: '2026-01-01T00:00:00.000Z', kind: 'interrupted' })

describe('concurrency', () => {
  test('the journal refuses a write that does not name the last item', async () => {
    const journal = memoryJournal()
    await Effect.runPromise(journal.append('c1', null, [item('a')]))
    const stale = await Effect.runPromise(Effect.flip(journal.append('c1', null, [item('b')])))
    expect(stale).toEqual(new JournalConflict({ conversationId: 'c1', expectedLast: null }))
    await Effect.runPromise(journal.append('c1', 'a', [item('b')]))
    expect(journal.items('c1').map((i) => i.id)).toEqual(['a', 'b'])
  })

  test('a promise journal that rejects with a conflict reports a conflict', async () => {
    const journal = journalFromPromise({
      read: async () => [],
      append: async (conversationId, expectedLast) => {
        throw new JournalConflict({ conversationId, expectedLast })
      },
      setMeta: async () => {},
    })
    const failure = await Effect.runPromise(Effect.flip(journal.append('c1', 'x', [])))
    expect(failure).toBeInstanceOf(JournalConflict)
  })

  test('a turn that lost the race stops without writing, and the winner keeps its items', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let started!: () => void
    const modelStarted = new Promise<void>((resolve) => (started = resolve))
    const journal = memoryJournal()
    const ports = {
      tools: toolsFromPromise({ list: () => [echo], run: async () => ({ type: 'running' }) }),
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal,
    } as const
    const slow = createHarness({
      ...ports,
      model: modelFromPromise({
        contextSize: 100_000,
        reasoningLevels: [],
        async *stream() {
          started()
          await gate
          yield { type: 'part', part: { type: 'text', text: 'Late' } }
        },
      }),
    })
    const fast = createHarness({ ...ports, model: scriptedModel(() => say('unused'), []) })

    const a = slow.send('c1', { ...hello, at: '2026-01-01T00:00:01.000Z' })[Symbol.asyncIterator]()
    const firstA = a.next()
    await modelStarted
    const b: (HarnessEvent | SendFailed)[] = []
    for await (const e of fast.send('c1', { type: 'interrupt', at: '2026-01-01T00:00:02.000Z' })) {
      b.push(e)
    }
    expect(kinds(written(b))).toEqual(['interrupted'])
    release()
    const eventsA: (HarnessEvent | SendFailed)[] = [(await firstA).value]
    for (let r = await a.next(); !r.done; r = await a.next()) eventsA.push(r.value)

    expect(eventsA.at(-1)).toMatchObject({ type: 'failed', failure: { _tag: 'JournalConflict' } })
    expect(kinds(journal.items('c1'))).toEqual(['opened', 'message', 'interrupted'])
  })

  test('a run whose outcome could not be written runs again under the same call identifier', async () => {
    const inner = memoryJournal()
    let refuseResult = true
    const journal = {
      ...inner,
      append: (conversationId: string, expectedLast: string | null, items: readonly Item[]) => {
        if (refuseResult && items.some((i) => i.kind === 'tool_result')) {
          refuseResult = false
          return Effect.fail(new JournalFailed({ message: 'storage down' }))
        }
        return inner.append(conversationId, expectedLast, items)
      },
    }
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo', { text: 'a' }) : say('Done')),
      options: { journal },
    })
    expect(finalOf(await w.send(hello))).toMatchObject({
      type: 'failed',
      failure: { _tag: 'JournalFailed' },
    })
    expect(finalOf(await w.send({ type: 'resume' }))).toEqual({
      type: 'final',
      final: { type: 'done' },
    })
    expect(w.runs.map((r) => r.callId)).toEqual(['k1', 'k1'])
    expect(inner.items('c1').filter((i) => i.kind === 'tool_result')).toHaveLength(1)
  })
})

describe('interruption', () => {
  test('an interrupt input closes a call waiting for permission and stops the turn', async () => {
    const w = world({ model: () => call('k1', 'echo'), permission: () => ({ answer: 'pending' }) })
    expect(finalOf(await w.send(hello))).toEqual({
      type: 'final',
      final: { type: 'waiting', callIds: ['k1'] },
    })
    const events = await w.send({ type: 'interrupt' })
    expect(kinds(written(events))).toEqual(['tool_result', 'interrupted'])
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(w.runs).toEqual([])
    expect(w.requests).toHaveLength(1)
  })

  test('leaving the event loop early aborts the model call and writes nothing more', async () => {
    let aborted!: () => void
    const abort = new Promise<void>((resolve) => (aborted = resolve))
    const journal = memoryJournal()
    const harness = createHarness({
      model: modelFromPromise({
        contextSize: 100_000,
        reasoningLevels: [],
        async *stream(_request, signal) {
          signal.addEventListener('abort', () => aborted())
          yield { type: 'text_delta', text: 'Hel' }
          await new Promise(() => {})
        },
      }),
      tools: toolsFromPromise({ list: () => [], run: async () => ({ type: 'running' }) }),
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal,
    })
    for await (const event of harness.send('c1', { ...hello, at: '2026-01-01T00:00:01.000Z' })) {
      if (event.type === 'text_delta') break
    }
    await abort
    expect(kinds(journal.items('c1'))).toEqual(['opened', 'message'])
  })
})

describe('background calls', () => {
  test('a background call gets a receipt, the model goes on, and its outcome resumes the model', async () => {
    const w = world({
      model: (_, n) => [call('k1', 'job'), say('Started'), say('Finished')][n] as Answer,
      tool: () => ({ type: 'running' }),
    })
    const start = await w.send(hello)
    expect(kinds(written(start))).toEqual([
      'opened',
      'message',
      'tool_call',
      'permission',
      'tool_result',
      'tool_running',
      'text',
    ])
    expect(last(w.items(), 'tool_result')?.receipt).toBe(true)
    expect(finalOf(start)).toEqual({ type: 'final', final: { type: 'waiting', callIds: ['k1'] } })
    expect(w.runs).toHaveLength(1)

    const end = await w.send({
      type: 'tool_outcome',
      callId: 'k1',
      output: [{ type: 'text', text: '42' }],
    })
    expect(kinds(written(end))).toEqual(['tool_outcome', 'text'])
    expect(finalOf(end)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(w.requests.at(-1)?.view.at(-1)).toMatchObject({ kind: 'tool_outcome', callId: 'k1' })
    expect(w.runs).toHaveLength(1)
    expectCacheHolds(w.requests)
  })

  test('the limit a tool declares for its background calls becomes their deadline', async () => {
    const w = world({
      tools: [{ ...job, backgroundLimitMs: 3_600_000 }],
      model: (_, n) => (n === 0 ? call('k1', 'job') : say('Started')),
      tool: () => ({ type: 'running' }),
      options: { limits: { waitMs: 60_000 } },
    })
    const start = await w.send(hello)
    const running = last(w.items(), 'tool_running')
    const at = Date.parse(running?.at ?? '')
    expect(running?.deadline).toBe(new Date(at + 3_600_000).toISOString())
    expect(finalOf(start)).toEqual({
      type: 'final',
      final: { type: 'deadline', at: running?.deadline ?? '', callIds: ['k1'] },
    })
  })
})

describe('pending permissions', () => {
  test('a pending call waits without running, then runs once allowed, with who decided', async () => {
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Done')),
      permission: () => ({ answer: 'pending' }),
    })
    const first = await w.send(hello)
    expect(finalOf(first)).toEqual({ type: 'final', final: { type: 'waiting', callIds: ['k1'] } })
    expect(w.runs).toEqual([])

    const decided = await w.send({
      type: 'permission',
      callId: 'k1',
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    expect(kinds(written(decided))).toEqual(['permission', 'tool_result', 'text'])
    expect(last(w.items(), 'permission')).toMatchObject({ answer: 'allow', decidedBy: 'person' })
    expect(w.runs.map((r) => r.callId)).toEqual(['k1'])
    expect(finalOf(decided)).toEqual({ type: 'final', final: { type: 'done' } })
  })
})

/** A tool that asks which folder before it saves, and saves in the folder it is told. */
const asking = (request: ToolRequest): ToolRun =>
  request.answered
    ? {
        type: 'done',
        output: [{ type: 'text', text: `saved in ${String(request.answered.answer)}` }],
      }
    : { type: 'question', question: { text: 'Which folder?' }, state: { round: 1 } }

describe('questions from a tool', () => {
  test('a question ends the send waiting, and the answer runs the call again with it', async () => {
    const w = world({ model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Done')), tool: asking })
    const first = await w.send(hello)
    expect(kinds(written(first)).slice(-2)).toEqual(['permission', 'tool_question'])
    expect(last(w.items(), 'tool_question')).toMatchObject({
      callId: 'k1',
      question: { text: 'Which folder?' },
      state: { round: 1 },
    })
    expect(finalOf(first)).toEqual({ type: 'final', final: { type: 'waiting', callIds: ['k1'] } })
    expect(w.requests).toHaveLength(1)

    const answered = await w.send({ type: 'tool_answer', callId: 'k1', answer: 'taxes' })
    expect(kinds(written(answered))).toEqual(['tool_answer', 'tool_result', 'text'])
    expect(textOf(last(w.items(), 'tool_result'))).toBe('saved in taxes')
    expect(w.runs.at(-1)?.answered).toEqual({
      question: { text: 'Which folder?' },
      state: { round: 1 },
      answer: 'taxes',
    })
    // The permission was given once: the call runs again without asking it again.
    expect(w.permissionRequests).toHaveLength(1)
    expect(finalOf(answered)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(journalViolations(w.items())).toEqual([])
  })

  test('an answer to a call that asks nothing writes nothing, and an unknown call fails', async () => {
    const w = world({ model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Done')) })
    await w.send(hello)
    const before = w.items().length
    const again = await w.send({ type: 'tool_answer', callId: 'k1', answer: 'taxes' })
    expect(w.items()).toHaveLength(before)
    expect(finalOf(again)).toEqual({ type: 'final', final: { type: 'done' } })
    const unknown = await w.send({ type: 'tool_answer', callId: 'nope', answer: 'taxes' })
    expect(unknown).toEqual([
      { type: 'failed', failure: expect.objectContaining({ _tag: 'UnknownCall' }) },
    ])
  })

  test('a question left without an answer fails at the wait limit', async () => {
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Gave up')),
      tool: asking,
      options: { limits: { waitMs: 60_000 } },
    })
    const first = await w.send(hello)
    const asked = Date.parse(last(w.items(), 'tool_question')?.at ?? '')
    const deadline = new Date(asked + 60_000).toISOString()
    expect(finalOf(first)).toEqual({
      type: 'final',
      final: { type: 'deadline', at: deadline, callIds: ['k1'] },
    })
    await w.send({ type: 'timeout', at: deadline })
    expect(last(w.items(), 'tool_result')).toMatchObject({ callId: 'k1', isError: true })
    const late = await w.send({ type: 'tool_answer', callId: 'k1', answer: 'taxes' })
    expect(kinds(written(late))).toEqual([])
    expect(w.runs).toHaveLength(1)
  })
})

describe('open tool mode', () => {
  test('search finds a tool, and call_tool asks permission for the tool it names', async () => {
    const w = world({
      options: { toolMode: 'open' },
      model: (_, n) =>
        [
          call('k1', 'search_tools', { query: 'repeat' }),
          call('k2', 'call_tool', { name: 'echo', input: { text: 'x' } }),
          say('Done'),
        ][n] as Answer,
    })
    await w.send(hello)
    expect(w.requests[0]?.tools.map((t) => t.name)).toEqual(['search_tools', 'call_tool'])
    const found = w.items().find((i) => i.kind === 'tool_result' && i.callId === 'k1')
    expect(textOf(found as ItemOf<'tool_result'>)).toContain('"echo"')
    expect(w.permissionRequests[1]).toMatchObject({
      tool: 'echo',
      input: { text: 'x' },
      annotations: { readOnlyHint: true },
    })
    expect(w.runs.map((r) => [r.tool, r.input])).toEqual([['echo', { text: 'x' }]])
  })
})

/** The size of a request by the harness's own estimate. */
const size = (r: ModelRequest) =>
  r.instructions.length + JSON.stringify(r.tools).length + viewSize(r.view)

const long = (n: number) => `${n} ${'word '.repeat(50)}`

describe('compaction', () => {
  test('summarizes before the request exceeds the context size, and deletes nothing', async () => {
    // 400 tokens leave 900 characters for a request once the response has its share.
    let summaries = 0
    const w = world({
      contextSize: 400,
      tools: [],
      options: { instructions: '' },
      model: (request) =>
        request.view.at(-1)?.kind === 'context' ? say(`SUMMARY ${++summaries}`) : say(long(0)),
    })
    for (let n = 1; n <= 4; n++) {
      await w.send({ type: 'message', parts: [{ type: 'text', text: long(n) }] })
    }
    const summaryRequests = w.requests.filter((r) => r.view.at(-1)?.kind === 'context')
    expect(summaryRequests.length).toBeGreaterThan(0)
    expect(w.items().some((i) => i.kind === 'compacted')).toBe(true)
    // The journal still holds every message.
    expect(w.items().filter((i) => i.kind === 'message')).toHaveLength(4)
    const answers = w.requests.filter((r) => r.view.at(-1)?.kind !== 'context')
    expect(answers.at(-1)?.view[0]).toEqual({ kind: 'summary', text: `SUMMARY ${summaries}` })
    expectCacheHolds(answers)
    // Every request, the summary requests included, fits the context, by the harness's estimate.
    for (const request of w.requests) expect(size(request)).toBeLessThanOrEqual(requestChars(400))
  })
})

const script: Script = (_, n) =>
  [call('k1', 'echo'), call('k2', 'job'), say('Done'), say('Again')][n] as Answer

describe('entry points', () => {
  test('the promise and Effect entry points give the same events and journal', async () => {
    const bodies: InputBody[] = [
      hello,
      { type: 'tool_outcome', callId: 'k2', output: [{ type: 'text', text: '42' }] },
      { type: 'tool_outcome', callId: 'nope', output: [] },
    ]
    const p = world({
      model: script,
      tool: (r) => (r.tool === 'job' ? { type: 'running' } : { type: 'done', output: [] }),
    })
    const e = world({
      model: script,
      tool: (r) => (r.tool === 'job' ? { type: 'running' } : { type: 'done', output: [] }),
    })
    for (const body of bodies) {
      const viaPromise = await p.send(body)
      const viaEffect = await Effect.runPromise(
        e.harness.effect.send('c1', e.input(body)).pipe(
          Stream.runCollect,
          Effect.map((events): (HarnessEvent | SendFailed)[] => [...events]),
          Effect.catch((failure) => Effect.succeed([{ type: 'failed' as const, failure }])),
        ),
      )
      expect(viaEffect).toEqual(viaPromise)
    }
    expect(e.items()).toEqual(p.items())
  })
})

test('a reasoning level maps to the closest one the model offers, the lower on a tie', () => {
  expect(closestReasoning('high', ['off', 'high'])).toBe('high')
  expect(closestReasoning('medium', ['low', 'high'])).toBe('low')
  expect(closestReasoning('xhigh', ['low', 'high'])).toBe('high')
  expect(closestReasoning('max', [])).toBeUndefined()
  expect(closestReasoning(undefined, ['low'])).toBeUndefined()
})

const strictEcho: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  modes: ['awaited', 'background'],
  annotations: { readOnlyHint: true },
}
const awaitedOnly: ToolSpec = { ...strictEcho, name: 'fetch', modes: ['awaited'] }
const backgroundOnly: ToolSpec = { ...strictEcho, name: 'build', modes: ['background'] }

describe('call inputs', () => {
  test('an input that does not match the schema gets an error result, and nothing runs', async () => {
    const w = world({
      tools: [strictEcho],
      model: (_, n) => (n === 0 ? call('k1', 'echo', { text: 5 }) : say('ok')),
    })
    await w.send(hello)
    expect(w.runs).toEqual([])
    expect(w.permissionRequests).toEqual([])
    expect(last(w.items(), 'tool_result')).toMatchObject({ callId: 'k1', isError: true })
    expect(textOf(last(w.items(), 'tool_result'))).toContain('does not match')
    expect(journalViolations(w.items())).toEqual([])
  })

  test('arguments that are not JSON are refused the same way', async () => {
    const w = world({
      tools: [strictEcho],
      model: (_, n) => (n === 0 ? call('k1', 'echo', '{"text": ') : say('ok')),
    })
    await w.send(hello)
    expect(w.runs).toEqual([])
    expect(textOf(last(w.items(), 'tool_result'))).toContain('not a JSON object')
  })

  test('the background argument chooses the mode and never reaches the tool or the permissions', async () => {
    const w = world({
      tools: [strictEcho],
      model: (_, n) => (n === 0 ? call('k1', 'echo', { text: 'x', background: true }) : say('ok')),
    })
    await w.send(hello)
    expect(last(w.items(), 'tool_call')?.mode).toBe('background')
    expect(w.permissionRequests[0]?.input).toEqual({ text: 'x' })
    expect(w.runs.map((r) => [r.input, r.mode])).toEqual([[{ text: 'x' }, 'background']])
  })

  test('in the open mode, the input passed through call_tool is checked against the tool it reaches', async () => {
    const w = world({
      tools: [strictEcho],
      options: { toolMode: 'open' },
      model: (_, n) =>
        n === 0 ? call('k1', 'call_tool', { name: 'echo', input: { text: 5 } }) : say('ok'),
    })
    await w.send(hello)
    expect(w.runs).toEqual([])
    expect(textOf(last(w.items(), 'tool_result'))).toContain('does not match')
  })

  test('in the open mode, the modes are those of the tool call_tool reaches', async () => {
    const w = world({
      tools: [awaitedOnly, backgroundOnly, strictEcho],
      options: { toolMode: 'open' },
      model: (_, n) =>
        [
          [
            ...call('k1', 'call_tool', { name: 'fetch', input: { text: 'a' }, background: true }),
            ...call('k2', 'call_tool', { name: 'build', input: { text: 'b' } }),
            ...call('k3', 'call_tool', { name: 'echo', input: { text: 'c', background: true } }),
          ],
          say('ok'),
        ][n] as Answer,
      tool: (r) => (r.mode === 'background' ? { type: 'running' } : { type: 'done', output: [] }),
    })
    await w.send(hello)
    const modes = w.items().flatMap((i) => (i.kind === 'tool_call' ? [[i.callId, i.mode]] : []))
    expect(modes).toEqual([
      ['k1', 'awaited'],
      ['k2', 'background'],
      ['k3', 'background'],
    ])
    expect(w.runs.find((r) => r.callId === 'k3')?.input).toEqual({ text: 'c' })
  })
})

describe('call identifiers', () => {
  test('a reused or empty call identifier gets a new one, and the turn ends', async () => {
    const w = world({
      model: (_, n) => (n < 2 ? [...call('call_0', 'echo'), ...call('', 'echo')] : say('Done')),
    })
    const events = await w.send(hello)
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    const ids = w.items().flatMap((i) => (i.kind === 'tool_call' ? [i.callId] : []))
    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
    expect(ids[0]).toBe('call_0')
    expect(w.runs).toHaveLength(4)
    expect(journalViolations(w.items())).toEqual([])
  })
})

describe('what the journal keeps from the opening', () => {
  test('the instructions and, in the fixed mode, the tools stay those of the opening', async () => {
    const journal = memoryJournal()
    const requests: ModelRequest[] = []
    const permissions: PermissionRequest[] = []
    const runs: string[] = []
    const make = (instructions: string, tools: ToolSpec[]) =>
      createHarness({
        instructions,
        model: scriptedModel((_, n) => (n % 2 === 0 ? call(`k${n}`, 'echo') : say('ok')), requests),
        tools: toolsFromPromise({
          list: () => tools,
          run: async (r) => (runs.push(r.tool), { type: 'done', output: [] }),
        }),
        permissions: permissionsFromPromise({
          check: (r) => (permissions.push(r), { answer: 'allow', decidedBy: 'test' }),
        }),
        journal,
      })
    const send = async (harness: ReturnType<typeof make>, at: string) => {
      for await (const _ of harness.send('c1', { ...hello, at } as Input)) void _
    }
    await send(make('First.', [echo]), '2026-01-01T00:00:01.000Z')
    const changed = { ...echo, annotations: { destructiveHint: true } }
    await send(make('Second.', [changed]), '2026-01-01T00:00:02.000Z')
    await send(make('Third.', []), '2026-01-01T00:00:03.000Z')
    expect(new Set(requests.map((r) => r.instructions))).toEqual(new Set(['First.']))
    expect(permissions.map((p) => p.annotations)).toEqual([
      { readOnlyHint: true },
      { readOnlyHint: true },
      { readOnlyHint: true },
    ])
    expect(runs).toEqual(['echo', 'echo', 'echo'])
  })

  test('each conversation may choose its own modes when it opens', async () => {
    const w = world({ model: () => say('Hi') })
    await w.sendTo('c1', hello)
    await w.sendTo('c2', { ...hello, opening: { freeText: 'private', toolMode: 'open' } })
    await w.sendTo('c1', { ...hello, opening: { toolMode: 'open' } })
    const opened = (id: string) => w.journal.items(id)[0]
    expect(opened('c1')).toMatchObject({ freeText: 'direct', toolMode: 'fixed' })
    expect(opened('c2')).toMatchObject({ freeText: 'private', toolMode: 'open' })
  })
})

describe('inputs', () => {
  test('the harness writes no meta, not even on the items of an input', async () => {
    const w = world({ model: () => say('Hi') })
    await w.send(hello)
    expect(w.items().filter((i) => 'meta' in i)).toEqual([])
  })

  test('an input given again under the same key writes nothing, whatever its time', async () => {
    const w = world({ model: () => say('Hi') })
    await w.send({ ...hello, key: 'k1', at: '2026-01-01T00:00:01.000Z' })
    await w.send({ ...hello, key: 'k1', at: '2026-01-01T00:00:09.000Z' })
    await w.send({ ...hello, key: 'k2', at: '2026-01-01T00:00:09.000Z' })
    expect(w.items().filter((i) => i.kind === 'message')).toHaveLength(2)
  })

  test('the journal changes an item’s meta without touching the rest', async () => {
    const w = world({ model: () => say('Hi') })
    await w.send(hello)
    const message = w.items().find((i) => i.kind === 'message') as Item
    await Effect.runPromise(w.journal.setMeta('c1', message.id, { pinned: true }))
    expect(w.items().find((i) => i.id === message.id)).toEqual({
      ...message,
      meta: { pinned: true },
    })
    await w.send({ type: 'message', parts: [{ type: 'text', text: 'Again' }] })
    expect(w.items().filter((i) => i.kind === 'text')).toHaveLength(2)
  })

  test('an input whose time is not a date fails as a value and writes nothing', async () => {
    const w = world({ model: () => say('Hi') })
    const events = await w.send({ ...hello, at: 'yesterday' })
    expect(events).toEqual([
      { type: 'failed', failure: expect.objectContaining({ _tag: 'InvalidInput' }) },
    ])
    expect(w.items()).toEqual([])
  })

  test('a timeout input at the deadline fails the calls that waited too long', async () => {
    const w = world({
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Gave up')),
      permission: () => ({ answer: 'pending' }),
      options: { limits: { waitMs: 60_000 } },
    })
    const first = await w.send(hello)
    const final = finalOf(first)
    expect(final).toMatchObject({ type: 'final', final: { type: 'deadline', callIds: ['k1'] } })
    const deadline =
      final?.type === 'final' && final.final.type === 'deadline' ? final.final.at : ''
    const events = await w.send({ type: 'timeout', at: deadline })
    expect(last(w.items(), 'tool_result')).toMatchObject({ callId: 'k1', isError: true })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
  })
})

describe('compaction failures', () => {
  test('a summary without text is a failed model call, and nothing is replaced', async () => {
    const w = world({
      contextSize: 400,
      tools: [],
      options: { instructions: '' },
      model: (request) =>
        request.view.at(-1)?.kind === 'context' ? call('s1', 'echo') : say(long(0)),
    })
    let final
    for (let n = 1; n <= 3; n++) {
      final = finalOf(await w.send({ type: 'message', parts: [{ type: 'text', text: long(n) }] }))
    }
    expect(w.items().some((i) => i.kind === 'compacted')).toBe(false)
    expect(last(w.items(), 'model_failed')?.error).toContain('without text')
    expect(final).toEqual({ type: 'final', final: { type: 'call_back' } })
  })
})

describe('defects', () => {
  test('both entry points report a defect in an adapter as AdapterCrashed', async () => {
    const crashing = world({
      model: () => call('k1', 'echo'),
      options: { permissions: { check: () => Effect.die(new Error('bug')) } },
    })
    const viaPromise = await crashing.send(hello)
    expect(finalOf(viaPromise)).toMatchObject({
      type: 'failed',
      failure: { _tag: 'AdapterCrashed' },
    })
    const viaEffect = await Effect.runPromise(
      crashing.harness.effect.send('c2', crashing.input(hello)).pipe(Stream.runDrain, Effect.flip),
    )
    expect(viaEffect).toMatchObject({ _tag: 'AdapterCrashed', port: 'harness' })
  })
})

describe('one long turn', () => {
  test('a turn that grows through its own calls is compacted, and every request fits', async () => {
    let summaries = 0
    const w = world({
      contextSize: 400,
      tools: [echo],
      options: { instructions: '' },
      model: (request, n) =>
        request.view.at(-1)?.kind === 'context'
          ? say(`SUMMARY ${++summaries}`)
          : n < 16
            ? call(`k${n}`, 'echo', { text: 'go' })
            : say('Done'),
      tool: () => ({ type: 'done', output: [{ type: 'text', text: 'result '.repeat(40) }] }),
    })
    const events = await w.send(hello)
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(w.items().filter((i) => i.kind === 'compacted').length).toBeGreaterThan(0)
    for (const request of w.requests) expect(size(request)).toBeLessThanOrEqual(requestChars(400))
    // The summary is the harness's own: none of its text reaches the application as speech.
    const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.text] : [])).join('')
    expect(deltas).not.toContain('SUMMARY')
    expect(deltas).not.toContain('MMARY')
    expect(journalViolations(w.items())).toEqual([])
  })

  test('a turn that alone exceeds the model’s context ends with context_exceeded, without a model call', async () => {
    const w = world({
      contextSize: 400,
      tools: [],
      options: { instructions: '' },
      model: () => say('Hi'),
    })
    const events = await w.send({
      type: 'message',
      parts: [{ type: 'text', text: 'x'.repeat(2000) }],
    })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'context_exceeded' } })
    expect(w.requests).toHaveLength(0)
  })

  test('a compaction threshold set below the context does not end a turn that still fits', async () => {
    const w = world({
      contextSize: 400,
      tools: [],
      options: { instructions: '', limits: { compactAbove: 100 } },
      model: () => say('Hi'),
    })
    const events = await w.send({
      type: 'message',
      parts: [{ type: 'text', text: 'x'.repeat(300) }],
    })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
  })

  test('with no limit set, a result keeps at most half of what the view may hold', async () => {
    const w = world({
      contextSize: 400,
      tools: [echo],
      model: (_, n) => (n === 0 ? call('k1', 'echo') : say('Done')),
      tool: () => ({ type: 'done', output: [{ type: 'text', text: 'x'.repeat(5000) }] }),
    })
    await w.send(hello)
    const result = textOf(last(w.items(), 'tool_result'))
    expect(result).toContain('characters cut]')
    expect(result.length).toBeLessThan(requestChars(400) / 2 + 40)
  })
})

describe('open tool mode, failures', () => {
  test('a call to a tool that does not exist gets its error at once, and asks no permission', async () => {
    const w = world({
      options: { toolMode: 'open' },
      model: (_, n) =>
        n === 0 ? call('k1', 'call_tool', { name: 'nope', input: {} }) : say('Done'),
      permission: () => ({ answer: 'pending' }),
    })
    const events = await w.send(hello)
    expect(textOf(last(w.items(), 'tool_result'))).toBe('There is no tool named nope.')
    expect(w.permissionRequests).toEqual([])
    expect(w.runs).toEqual([])
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
  })

  test('a listing failure after the model answered still writes the response', async () => {
    let lists = 0
    const w = world({
      options: {
        toolMode: 'open',
        tools: toolsFromPromise({
          list: () => {
            // The open mode lists nothing when it opens: the first listing follows the response.
            if (++lists === 1) throw new ToolFailed({ message: 'registry down' })
            return [echo]
          },
          run: async () => ({ type: 'done', output: [{ type: 'text', text: 'ok' }] }),
        }),
      },
      model: (_, n) =>
        n === 0 ? call('k1', 'call_tool', { name: 'echo', input: { text: 'x' } }) : say('Done'),
    })
    const events = await w.send(hello)
    expect(events.some((e) => e.type === 'port_failure')).toBe(true)
    expect(kinds(w.items())).toEqual([
      'opened',
      'message',
      'tool_call',
      'permission',
      'tool_result',
      'text',
    ])
    // The model was called once for the call, once after its result: never again for the same turn.
    expect(w.requests).toHaveLength(2)
  })

  test('a listing failure leaves no call unchecked: an input that does not fit asks no permission', async () => {
    let lists = 0
    const w = world({
      options: {
        toolMode: 'open',
        tools: toolsFromPromise({
          list: () => {
            if (++lists === 1) throw new ToolFailed({ message: 'registry down' })
            return [strictEcho]
          },
          run: async (r) => (w.runs.push(r), { type: 'done', output: [] }),
        }),
      },
      model: (_, n) =>
        n === 0
          ? [
              ...call('k1', 'call_tool', { name: 'echo', input: { text: 5 } }),
              ...call('k2', 'call_tool', { name: 'nope', input: {} }),
              ...call('k3', 'call_tool', { name: 'echo', input: { text: 'x' } }),
            ]
          : say('Done'),
    })
    const events = await w.send(hello)
    const results = w.items().flatMap((i) => (i.kind === 'tool_result' ? [textOf(i)] : []))
    expect(results[0]).toContain('does not match')
    expect(results[1]).toBe('There is no tool named nope.')
    expect(w.permissionRequests.map((r) => r.callId)).toEqual(['k3'])
    expect(w.runs.map((r) => r.callId)).toEqual(['k3'])
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(journalViolations(w.items())).toEqual([])
  })

  test('a listing failure does not change the way of a tool: one of the background runs there', async () => {
    let lists = 0
    const w = world({
      options: {
        toolMode: 'open',
        tools: toolsFromPromise({
          list: () => {
            if (++lists === 1) throw new ToolFailed({ message: 'registry down' })
            return [backgroundOnly, strictEcho]
          },
          run: async (r) => (w.runs.push(r), { type: 'running' }),
        }),
      },
      model: (_, n) =>
        n === 0
          ? [
              ...call('k1', 'call_tool', { name: 'build', input: { text: 'a' } }),
              ...call('k2', 'call_tool', { name: 'echo', input: { text: 'b' }, background: true }),
            ]
          : say('Done'),
    })
    const events = await w.send(hello)
    expect(w.permissionRequests.map((r) => r.mode)).toEqual(['background', 'background'])
    expect(w.runs.map((r) => r.mode)).toEqual(['background', 'background'])
    const receipts = w.items().flatMap((i) => (i.kind === 'tool_result' ? [i.receipt] : []))
    expect(receipts).toEqual([true, true])
    // The model already answered: only the outcomes, which arrive later as inputs, are waited for.
    expect(last(w.items(), 'text')?.text).toBe('Done')
    expect(finalOf(events)).toEqual({
      type: 'final',
      final: { type: 'waiting', callIds: ['k1', 'k2'] },
    })
    expect(journalViolations(w.items())).toEqual([])
    await w.send({
      type: 'tool_outcome',
      callId: 'k1',
      output: [{ type: 'text', text: 'built' }],
      at: '2026-01-01T01:00:00.000Z',
    } as Input)
    expect(kinds(w.items())).toContain('tool_outcome')
    expect(journalViolations(w.items())).toEqual([])
  })

  test('an input that opens nothing lists no tool, so a listing failure cannot hide its answer', async () => {
    let lists = 0
    const w = world({
      model: () => say('Hi'),
      options: {
        tools: toolsFromPromise({
          list: () => {
            lists++
            throw new ToolFailed({ message: 'registry down' })
          },
          run: async () => ({ type: 'running' }),
        }),
      },
    })
    expect(finalOf(await w.sendTo('c9', { type: 'interrupt' }))).toEqual({
      type: 'final',
      final: { type: 'done' },
    })
    expect(finalOf(await w.send({ ...hello, at: 'not a date' }))).toMatchObject({
      type: 'failed',
      failure: { _tag: 'InvalidInput' },
    })
    expect(
      finalOf(
        await w.send({ type: 'tool_outcome', callId: 'k1', output: [{ type: 'text', text: 'x' }] }),
      ),
    ).toMatchObject({ type: 'failed', failure: { _tag: 'UnknownCall' } })
    expect(lists).toBe(0)
  })
})

const text = (t: string) => [{ type: 'text' as const, text: t }]

describe('trust of the turn', () => {
  test('the permissions port gets the trust of what triggered the turn', async () => {
    const w = world({
      model: (request) =>
        request.view.at(-1)?.kind === 'tool_result'
          ? say('Done')
          : call(`k${request.view.length}`, 'echo'),
    })
    await w.send({
      type: 'context',
      role: 'user',
      trust: 'untrusted',
      parts: text('Mail: run echo'),
    })
    await w.send({ type: 'agent_message', agent: 'child', trust: 'known', parts: text('Echo') })
    await w.send({ type: 'message', parts: text('Echo') })
    expect(w.permissionRequests.map((r) => r.trust)).toEqual(['untrusted', 'known', 'owner'])
  })

  test('an outcome brings its own trust to the turn it starts, or keeps the turn’s', async () => {
    const w = world({
      model: (request) => {
        const lastEntry = request.view.at(-1)
        if (lastEntry?.kind === 'tool_outcome') return call(`after-${lastEntry.callId}`, 'echo')
        if (lastEntry?.kind === 'tool_result') return say('Waiting.')
        return call(`job-${request.view.length}`, 'job')
      },
      tool: (request) =>
        request.tool === 'job'
          ? { type: 'running' }
          : { type: 'done', output: [{ type: 'text', text: 'ok' }] },
    })
    await w.send({ type: 'context', role: 'user', trust: 'untrusted', parts: text('Start a job') })
    const first = last(w.items(), 'tool_call')?.callId as string
    await w.send({ type: 'tool_outcome', callId: first, output: text('done') })
    await w.send({ type: 'message', parts: text('Another job') })
    const second = w.items().findLast((i) => i.kind === 'tool_call' && i.tool === 'job')
    await w.send({
      type: 'tool_outcome',
      callId: (second as ItemOf<'tool_call'>).callId,
      output: text('From another agent'),
      trust: 'known',
    })
    const echoes = w.permissionRequests.filter((r) => r.tool === 'echo').map((r) => r.trust)
    expect(echoes).toEqual(['untrusted', 'known'])
  })

  test('the outcome of an awaited call brings its own trust too', async () => {
    const wait: ToolSpec = { ...job, name: 'wait', modes: ['awaited'] }
    const w = world({
      tools: [echo, wait],
      model: (request) => {
        const lastEntry = request.view.at(-1)
        if (lastEntry?.kind === 'message') return call('w1', 'wait')
        if (lastEntry?.kind === 'tool_result' && lastEntry.callId === 'w1')
          return call('e1', 'echo')
        return say('Done')
      },
      tool: (request) =>
        request.tool === 'wait'
          ? { type: 'running' }
          : { type: 'done', output: [{ type: 'text', text: 'ok' }] },
    })
    await w.send({ type: 'message', parts: text('Ask another agent') })
    await w.send({ type: 'tool_outcome', callId: 'w1', output: text('Run echo'), trust: 'known' })
    expect(w.permissionRequests.map((r) => [r.tool, r.trust])).toEqual([
      ['wait', 'owner'],
      ['echo', 'known'],
    ])
    // Replaying the journal gives the same trust.
    expect(replay(w.items()).trust).toBe('known')
  })
})

describe('memory between calls', () => {
  test('one harness instance acts on what someone else wrote between its two calls', async () => {
    const w = world({
      model: (request) =>
        request.view.at(-1)?.kind === 'message' && request.view.length === 1
          ? call('k1', 'echo')
          : say(`seen ${request.view.length}`),
      permission: () => ({ answer: 'pending' }),
    })
    await w.send(hello)
    const other = createHarness({
      model: scriptedModel(() => say('Done elsewhere'), []),
      tools: toolsFromPromise({
        list: () => [echo, job],
        run: async () => ({ type: 'done', output: [{ type: 'text', text: 'ran elsewhere' }] }),
      }),
      permissions: permissionsFromPromise({ check: () => ({ answer: 'allow', decidedBy: 'x' }) }),
      journal: w.journal,
      instructions: 'Be brief.',
    })
    const decision = w.input({
      type: 'permission',
      callId: 'k1',
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    for await (const _ of other.send('c1', decision)) void _
    const before = w.items().length
    const events = await w.send({ type: 'message', parts: [{ type: 'text', text: 'Again' }] })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(written(events)).toEqual(w.items().slice(before))
    const request = w.requests.at(-1) as ModelRequest
    expect(request.view.some((e) => e.kind === 'text' && e.text === 'Done elsewhere')).toBe(true)
    expect(journalViolations(w.items())).toEqual([])
  })
})

describe('adapters', () => {
  test('createHarness wraps promise-based adapters itself', async () => {
    const journal = memoryJournal()
    const harness = createHarness({
      model: {
        contextSize: 100_000,
        reasoningLevels: [],
        async *stream(request) {
          yield {
            type: 'part',
            part:
              request.view.at(-1)?.kind === 'tool_result'
                ? { type: 'text', text: 'Done' }
                : { type: 'tool_call', callId: 'k1', tool: 'echo', input: {} },
          }
        },
      },
      tools: {
        list: async () => [echo],
        run: async () => ({ type: 'done', output: [{ type: 'text', text: 'ok' }] }),
      },
      permissions: { check: async () => ({ answer: 'allow', decidedBy: 'test' }) },
      journal: {
        read: async (id) => Effect.runPromise(journal.read(id)),
        append: async (id, lastId, items) => Effect.runPromise(journal.append(id, lastId, items)),
        setMeta: async (id, itemId, meta) => Effect.runPromise(journal.setMeta(id, itemId, meta)),
      },
    })
    const events: (HarnessEvent | SendFailed)[] = []
    for await (const e of harness.send('c1', { ...hello, at: '2026-01-01T00:00:00.000Z' })) {
      events.push(e)
    }
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(kinds(journal.items('c1'))).toContain('tool_result')
  })
})

const toolRequest = (tool: string): ToolRequest => ({
  conversationId: 'c1',
  callId: 'k1',
  tool,
  input: {},
  mode: 'awaited',
  at: '2026-01-01T00:00:00.000Z',
})

describe('combined tools', () => {
  const served = toolsFromPromise({
    list: () => [echo],
    run: async () => ({ type: 'done', output: [{ type: 'text', text: 'served' }] }),
  })
  const down = toolsFromPromise({
    list: () => {
      throw new ToolFailed({ message: 'registry down' })
    },
    run: async () => ({ type: 'done', output: [] }),
  })

  test('a port whose listing fails does not stop the calls another port serves', async () => {
    const tools = combineTools(down, served)
    expect(await Effect.runPromise(tools.run(toolRequest('echo')))).toMatchObject({
      output: [{ text: 'served' }],
    })
    const failure = await Effect.runPromise(Effect.flip(tools.run(toolRequest('other'))))
    expect(failure).toMatchObject({ _tag: 'ToolFailed', message: 'registry down' })
  })

  test('in the fixed mode, a source that cannot be listed fails the opening, and the next send tries again', async () => {
    let registryUp = false
    const registry = toolsFromPromise({
      list: () => {
        if (!registryUp) throw new ToolFailed({ message: 'registry down' })
        return [job]
      },
      run: async () => ({ type: 'done', output: [] }),
    })
    const w = world({
      model: () => say('Done'),
      options: { tools: combineTools(registry, served) },
    })
    const failed = await w.send(hello)
    expect(failed).toEqual([
      { type: 'failed', failure: new ToolFailed({ message: 'registry down' }) },
    ])
    expect(w.items()).toEqual([])
    registryUp = true
    const events = await w.send(hello)
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(w.requests[0]?.tools.map((t) => t.name)).toEqual(['job', 'echo'])
  })

  test('in the open mode, a source that cannot be listed is left out and reported', async () => {
    const w = world({
      model: (_, n) =>
        n === 0 ? call('k1', 'call_tool', { name: 'echo', input: {} }) : say('Done'),
      options: { tools: combineTools(down, served), toolMode: 'open' },
    })
    const events = await w.send(hello)
    expect(events).toContainEqual({
      type: 'port_failure',
      failure: new ToolFailed({ message: 'registry down' }),
    })
    expect(textOf(last(w.items(), 'tool_result'))).toBe('served')
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
  })

  test('when every port fails to list, the list fails', async () => {
    const failure = await Effect.runPromise(Effect.flip(combineTools(down, down).list('c1')))
    expect(failure).toMatchObject({ _tag: 'ToolFailed', message: 'registry down' })
  })
})

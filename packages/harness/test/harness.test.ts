// `send` end to end, through the public entry point, with a scripted model, real decision logic and
// the in-memory journal. The scripted model stands in for a provider: what a real adapter does with
// a request is left to the adapters' own tests.

import { describe, expect, test } from 'bun:test'
import { Effect, Stream } from 'effect'

import {
  type AssistantPart,
  createHarness,
  type HarnessEvent,
  type HarnessOptions,
  type Input,
  type InputBody,
  type Item,
  type ItemOf,
  JournalConflict,
  journalFromPromise,
  journalViolations,
  memoryJournal,
  ModelFailed,
  modelFromPromise,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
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

import { closestReasoning } from '../src/engine.ts'

type Answer = AssistantPart[] | { error: string }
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
      Stream.suspend(() => {
        requests.push(request)
        const answer = script(request, n++)
        if (!Array.isArray(answer)) return Stream.fail(new ModelFailed({ message: answer.error }))
        return Stream.fromIterable(
          answer.flatMap((part): ModelEvent[] =>
            part.type === 'text'
              ? [
                  { type: 'text_delta', text: part.text.slice(0, 2) },
                  { type: 'text_delta', text: part.text.slice(2) },
                  { type: 'part', part },
                ]
              : [{ type: 'part', part }],
          ),
        )
      }),
  }
}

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
        return w.permission?.(request) ?? { answer: 'allow' }
      },
    }),
    journal,
    ...w.options,
  })
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const input = (body: InputBody): Input => ({
    ...body,
    at: new Date((clock += 1000)).toISOString(),
  })
  const send = async (body: InputBody) => {
    const events: (HarnessEvent | SendFailed)[] = []
    for await (const event of harness.send('c1', input(body))) events.push(event)
    return events
  }
  return {
    harness,
    journal,
    requests,
    permissionRequests,
    runs,
    input,
    send,
    items: () => journal.items('c1'),
  }
}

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
      permissions: permissionsFromPromise({ check: () => ({ answer: 'allow' }) }),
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

  test('a model failure is written, reported, and ends the turn', async () => {
    const w = world({ model: () => ({ error: '503' }) })
    const events = await w.send(hello)
    expect(last(w.items(), 'model_failed')?.error).toBe('503')
    expect(events).toContainEqual({
      type: 'port_failure',
      failure: new ModelFailed({ message: '503' }),
    })
    expect(finalOf(events)).toEqual({ type: 'final', final: { type: 'done' } })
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
    await w.send({ type: 'message', parts: [{ type: 'text', text: 'Background' }] })
    const calls = [w.requests.length, w.runs.length, w.permissionRequests.length]

    const state = await w.harness.replay('c1')
    const rebuilt = replay(w.items())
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
      permissions: permissionsFromPromise({ check: () => ({ answer: 'allow' }) }),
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
      permissions: permissionsFromPromise({ check: () => ({ answer: 'allow' }) }),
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

const long = (n: number) => `${n} ${'word '.repeat(16)}`

describe('compaction', () => {
  test('summarizes before the request exceeds the context size, and deletes nothing', async () => {
    // 100 tokens leave about 220 characters for the view once the response has its share.
    let summaries = 0
    const w = world({
      contextSize: 100,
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

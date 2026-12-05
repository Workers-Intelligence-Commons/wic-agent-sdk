import { describe, expect, test } from 'bun:test'

import { accept, type InputBody, next, record } from '../src/decide.ts'
import type { Item, ItemOf } from '../src/journal.ts'
import { replay } from '../src/state.ts'
import { compactionRange } from '../src/view.ts'
import { BACKGROUND_ARGUMENT, readSearchResult, searchResult } from '../src/tools.ts'
import { callTool, conversation, either, job, say, textOf } from './driver.ts'

const hello: InputBody = { type: 'message', parts: [{ type: 'text', text: 'Hello' }] }
const kinds = (items: readonly Item[]) => items.map((i) => i.kind)
const last = <K extends Item['kind']>(items: readonly Item[], kind: K) =>
  items.findLast((i) => i.kind === kind) as ItemOf<K> | undefined

describe('inputs', () => {
  test('a message opens the conversation, calls the model, and ends done', () => {
    const c = conversation({ model: () => say('Hi') })
    expect(c.send(hello).final).toEqual({ type: 'done' })
    expect(kinds(c.journal)).toEqual(['opened', 'message', 'text'])
    expect(c.requests).toHaveLength(1)
  })

  test('injected context and a message from another agent each call the model', () => {
    const c = conversation({ model: () => say('Noted') })
    c.send({
      type: 'context',
      role: 'system',
      trust: 'owner',
      parts: [{ type: 'text', text: 'It is Monday' }],
    })
    c.send({
      type: 'agent_message',
      agent: 'child-1',
      trust: 'known',
      parts: [{ type: 'text', text: 'Done' }],
    })
    expect(kinds(c.journal)).toEqual(['opened', 'context', 'text', 'agent_message', 'text'])
    expect(c.state.trust).toBe('known')
    expect(c.requests[1]?.view.at(-1)).toMatchObject({ kind: 'agent_message', agent: 'child-1' })
  })

  test('the same input delivered twice is written once', () => {
    const c = conversation({ model: () => say('Hi') })
    const at = '2026-01-01T10:00:00.000Z'
    c.send(hello, at)
    expect(c.send(hello, at).written).toEqual([])
    expect(c.journal.filter((i) => i.kind === 'message')).toHaveLength(1)
  })

  test('an outcome or a decision for a call the journal does not hold is refused', () => {
    const c = conversation({ model: () => say('Hi') })
    c.send(hello)
    expect(c.send({ type: 'tool_outcome', callId: 'nope', output: [] }).failure).toEqual({
      _tag: 'UnknownCall',
      callId: 'nope',
    })
    expect(
      c.send({
        type: 'permission',
        callId: 'nope',
        decision: { answer: 'allow' },
        decidedBy: 'person',
      }).failure,
    ).toEqual({ _tag: 'UnknownCall', callId: 'nope' })
  })

  test('deferred context is written without a model call, and reaches the model with the next one', () => {
    const c = conversation({ model: () => say('Noted') })
    c.send(hello)
    const deferred = c.send({
      type: 'context',
      role: 'system',
      trust: 'untrusted',
      parts: [{ type: 'text', text: 'Working folder: /src' }],
      defer: true,
    })
    expect(deferred.final).toEqual({ type: 'done' })
    expect(kinds(deferred.written)).toEqual(['context'])
    expect(c.requests).toHaveLength(1)
    // It starts no turn, so it gives the turn no trust of its own.
    expect(c.state.trust).toBe('owner')
    c.send({ type: 'message', parts: [{ type: 'text', text: 'Where am I?' }] })
    expect(c.requests[1]?.view.slice(-2)).toMatchObject([
      { kind: 'context', parts: [{ text: 'Working folder: /src' }] },
      { kind: 'message' },
    ])
  })

  test('deferred context can open a conversation, and still calls no model', () => {
    const c = conversation({ model: () => say('Hi') })
    const opened = c.send({ type: 'context', role: 'user', trust: 'owner', parts: [], defer: true })
    expect(opened.final).toEqual({ type: 'done' })
    expect(kinds(c.journal)).toEqual(['opened', 'context'])
    expect(c.requests).toHaveLength(0)
  })

  test('a resume with nothing to lift writes nothing', () => {
    const c = conversation({ model: () => say('Hi') })
    c.send(hello)
    expect(c.send({ type: 'resume' })).toEqual({ final: { type: 'done' }, written: [] })
  })

  test('the reasoning level of the last message holds for every model call until the next message', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Done')),
    })
    c.send({ ...hello, reasoning: 'high' })
    c.send({ type: 'message', parts: [{ type: 'text', text: 'Thanks' }] })
    expect(c.requests.map((r) => r.reasoning)).toEqual(['high', 'high', undefined])
  })
})

describe('awaited calls', () => {
  test('an allowed call runs, and its result goes to the model before it is called again', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('k1', 'echo', { text: 'x' }) : say('Done')),
      tool: () => ({ output: [{ type: 'text', text: 'x' }] }),
    })
    expect(c.send(hello).final).toEqual({ type: 'done' })
    expect(kinds(c.journal)).toEqual([
      'opened',
      'message',
      'tool_call',
      'permission',
      'tool_result',
      'text',
    ])
    expect(c.requests[1]?.view.at(-1)).toMatchObject({ kind: 'tool_result', callId: 'k1' })
  })

  test('a denial goes back to the model as the result of the call, with its reason', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Understood')),
      permission: () => ({ answer: 'deny', reason: 'not on weekends', decidedBy: 'rule' }),
    })
    c.send(hello)
    expect(c.runs).toEqual([])
    const result = last(c.journal, 'tool_result')
    expect(result?.isError).toBe(true)
    expect(textOf(result?.output ?? [])).toContain('not on weekends')
    expect(last(c.journal, 'permission')).toMatchObject({ answer: 'deny', decidedBy: 'rule' })
  })

  test('a pending permission blocks its call, and the model, until the decision arrives', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Done')),
      permission: () => ({ answer: 'pending' }),
    })
    expect(c.send(hello).final).toEqual({ type: 'waiting', callIds: ['k1'] })
    // A message while the call waits is written, but the model is not called with an open call.
    const waiting = c.send({ type: 'message', parts: [{ type: 'text', text: 'Any news?' }] })
    expect(waiting.final).toEqual({ type: 'waiting', callIds: ['k1'] })
    expect(c.requests).toHaveLength(1)
    expect(c.runs).toEqual([])

    const decided = c.send({
      type: 'permission',
      callId: 'k1',
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    expect(decided.final).toEqual({ type: 'done' })
    expect(c.runs).toEqual(['k1'])
    // The result follows its call in the view, before the message that arrived meanwhile.
    expect(c.requests[1]?.view.map((e) => e.kind)).toEqual([
      'message',
      'tool_call',
      'tool_result',
      'message',
    ])
  })

  test('a decision to deny a pending call gives it the reason as its result', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('OK')),
      permission: () => ({ answer: 'pending' }),
    })
    c.send(hello)
    c.send({
      type: 'permission',
      callId: 'k1',
      decision: { answer: 'deny', reason: 'too risky' },
      decidedBy: 'parent agent',
    })
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toContain('too risky')
    expect(c.runs).toEqual([])
  })

  test('a call whose outcome comes later is not run again, and its outcome resumes the model', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Got it')),
      tool: () => 'later',
    })
    expect(c.send(hello).final).toEqual({ type: 'waiting', callIds: ['k1'] })
    expect(c.send({ type: 'resume' }).final).toEqual({ type: 'waiting', callIds: ['k1'] })
    expect(c.runs).toEqual(['k1'])
    const out = c.send({
      type: 'tool_outcome',
      callId: 'k1',
      output: [{ type: 'text', text: '42' }],
    })
    expect(out.final).toEqual({ type: 'done' })
    expect(kinds(out.written)).toEqual(['tool_result', 'text'])
    // A second delivery of the same outcome is not written again.
    expect(c.send({ type: 'tool_outcome', callId: 'k1', output: [] }).written).toEqual([])
  })

  test('a call to a tool that does not exist gets an error result without asking permission', () => {
    const c = conversation({ model: (_, n) => (n === 0 ? callTool('k1', 'rm_rf') : say('Sorry')) })
    c.send(hello)
    expect(kinds(c.journal)).not.toContain('permission')
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toContain('rm_rf')
  })

  test('a result longer than the limit is cut', () => {
    const c = conversation(
      {
        model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Done')),
        tool: () => ({ output: [{ type: 'text', text: 'x'.repeat(50) }] }),
      },
      { limits: { resultChars: 10 } },
    )
    c.send(hello)
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toBe(
      `${'x'.repeat(10)}\n[40 characters cut]`,
    )
  })
  test('a cut never splits a surrogate pair', () => {
    const c = conversation(
      {
        model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Done')),
        tool: () => ({ output: [{ type: 'text', text: 'a😀b' }] }),
      },
      { limits: { resultChars: 2 } },
    )
    c.send(hello)
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toBe('a\n[3 characters cut]')
  })

  test('a lone surrogate in a message is written like any text', () => {
    const c = conversation({ model: () => say('\uD83D') })
    c.send({ type: 'message', parts: [{ type: 'text', text: 'broken \uDE00' }] })
    expect(kinds(c.journal)).toEqual(['opened', 'message', 'text'])
  })
})

describe('background calls', () => {
  test('a background call gets a receipt at once, the model goes on, and the outcome comes as an input', () => {
    const c = conversation({
      model: (_, n) => [callTool('b1', 'job'), say('Started it.'), say('Thanks')][n] ?? say('?'),
      tool: () => 'later',
    })
    const first = c.send(hello)
    expect(first.final).toEqual({ type: 'waiting', callIds: ['b1'] })
    const receipt = last(c.journal, 'tool_result')
    expect(receipt).toMatchObject({ callId: 'b1', receipt: true })
    // The model was called again in the same turn, after the receipt.
    expect(c.requests).toHaveLength(2)
    expect(c.runs).toEqual(['b1'])

    const done = c.send({
      type: 'tool_outcome',
      callId: 'b1',
      output: [{ type: 'text', text: 'built' }],
    })
    expect(done.final).toEqual({ type: 'done' })
    expect(c.requests[2]?.view.at(-1)).toMatchObject({ kind: 'tool_outcome', callId: 'b1' })
  })

  test('a pending background call gets a receipt that says so, then runs once allowed', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('b1', 'job') : say('Waiting.')),
      permission: () => ({ answer: 'pending' }),
      tool: () => 'later',
    })
    expect(c.send(hello).final).toEqual({ type: 'waiting', callIds: ['b1'] })
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toContain('permission')
    expect(c.runs).toEqual([])
    c.send({ type: 'permission', callId: 'b1', decision: { answer: 'allow' }, decidedBy: 'person' })
    expect(c.runs).toEqual(['b1'])
    expect(last(c.journal, 'tool_running')?.callId).toBe('b1')
  })

  test('a denied pending background call gets the denial as its outcome', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('b1', 'job') : say('OK')),
      permission: () => ({ answer: 'pending' }),
    })
    c.send(hello)
    const out = c.send({
      type: 'permission',
      callId: 'b1',
      decision: { answer: 'deny', reason: 'no' },
      decidedBy: 'person',
    })
    expect(out.written[1]).toMatchObject({ kind: 'tool_outcome', callId: 'b1', isError: true })
    expect(out.final).toEqual({ type: 'done' })
  })

  test('when a tool allows both ways, the model chooses through the background argument', () => {
    const c = conversation({
      model: (_, n) =>
        n === 0
          ? [
              { type: 'tool_call', callId: 'a', tool: 'either', input: { q: '1' } },
              {
                type: 'tool_call',
                callId: 'b',
                tool: 'either',
                input: { q: '2', [BACKGROUND_ARGUMENT]: true },
              },
            ]
          : say('ok'),
      tool: (call) => (call.mode === 'background' ? 'later' : { output: [] }),
    })
    c.send(hello)
    expect(c.state.calls.map((call) => [call.callId, call.mode])).toEqual([
      ['a', 'awaited'],
      ['b', 'background'],
    ])
    const presented = c.state.opened?.tools.find((t) => t.name === either.name)
    expect(presented?.inputSchema).toMatchObject({
      properties: { [BACKGROUND_ARGUMENT]: { type: 'boolean' } },
    })
    // A tool with one way gets no such argument.
    expect(JSON.stringify(c.state.opened?.tools.find((t) => t.name === 'echo'))).not.toContain(
      BACKGROUND_ARGUMENT,
    )
  })
})

describe('final states', () => {
  test('a turn that spends its model calls asks to be called back, and a resume goes on', () => {
    const c = conversation(
      { model: (_, n) => (n < 3 ? callTool(`k${n}`, 'echo') : say('Finished')) },
      { limits: { modelCalls: 2 } },
    )
    expect(c.send(hello).final).toEqual({ type: 'call_back' })
    expect(c.requests).toHaveLength(2)
    const resumed = c.send({ type: 'resume' })
    expect(resumed.written[0]?.kind).toBe('resumed')
    expect(resumed.final).toEqual({ type: 'done' })
    expect(c.requests).toHaveLength(4)
  })

  test('a waiting call gives a deadline, after which it fails and the model goes on', () => {
    const c = conversation(
      {
        model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Gave up')),
        permission: () => ({ answer: 'pending' }),
      },
      { limits: { waitMs: 60_000 } },
    )
    const start = c.send(hello, '2026-01-01T10:00:00.000Z')
    expect(start.final).toEqual({
      type: 'deadline',
      at: '2026-01-01T10:01:00.000Z',
      callIds: ['k1'],
    })
    expect(c.send({ type: 'resume' }, '2026-01-01T10:00:30.000Z').final).toMatchObject({
      type: 'deadline',
    })
    const late = c.send({ type: 'resume' }, '2026-01-01T10:01:00.000Z')
    expect(late.final).toEqual({ type: 'done' })
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toContain('deadline')
    // A decision after the deadline changes nothing.
    expect(
      c.send({
        type: 'permission',
        callId: 'k1',
        decision: { answer: 'allow' },
        decidedBy: 'person',
      }).written,
    ).toEqual([])
  })

  test('a running background call has its tool’s own deadline, and the wait limit does not apply', () => {
    const c = conversation(
      {
        model: (_, n) =>
          n === 0
            ? [
                ...callTool('b1', 'job'),
                ...callTool('b2', 'either', { [BACKGROUND_ARGUMENT]: true }),
              ]
            : say('Waiting.'),
        tool: (call) => (call.callId === 'b1' ? { limitMs: 600_000 } : 'later'),
      },
      { limits: { waitMs: 60_000 } },
    )
    const start = c.send(hello, '2026-01-01T10:00:00.000Z')
    // b2's tool set no limit: it may run for good, whatever `waitMs` says.
    expect(start.final).toEqual({
      type: 'deadline',
      at: '2026-01-01T10:10:00.000Z',
      callIds: ['b1', 'b2'],
    })
    const past = c.send({ type: 'timeout' }, '2026-01-01T10:10:00.000Z')
    expect(last(c.journal, 'tool_outcome')).toMatchObject({ callId: 'b1', isError: true })
    expect(past.final).toEqual({ type: 'waiting', callIds: ['b2'] })
  })

  test('an awaited call whose outcome comes later waits under the wait limit', () => {
    const c = conversation(
      {
        model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Gave up')),
        tool: () => ({ limitMs: 600_000 }),
      },
      { limits: { waitMs: 60_000 } },
    )
    const start = c.send(hello, '2026-01-01T10:00:00.000Z')
    expect(start.final).toEqual({
      type: 'deadline',
      at: '2026-01-01T10:01:00.000Z',
      callIds: ['k1'],
    })
  })

  test('a turn that alone exceeds the context ends with its own final state, and calls no model', () => {
    const c = conversation({ model: () => say('Hi') }, { limits: { compactAbove: 100 }, room: 100 })
    const big = c.send({ type: 'message', parts: [{ type: 'text', text: 'x'.repeat(150) }] })
    expect(big.final).toEqual({ type: 'context_exceeded' })
    expect(c.requests).toHaveLength(0)
    // Nothing is written for it: the same journal gives the same answer until something changes.
    expect(c.send({ type: 'resume' })).toEqual({ final: { type: 'context_exceeded' }, written: [] })
    expect(kinds(c.send({ type: 'interrupt' }).written)).toEqual(['interrupted'])
  })

  test('a failed model call is recorded, nothing restarts it, and a resume tries again', () => {
    const c = conversation({ model: (_, n) => (n === 0 ? { error: '503' } : say('Back')) })
    expect(c.send(hello).final).toEqual({ type: 'call_back' })
    expect(last(c.journal, 'model_failed')?.error).toBe('503')
    expect(c.requests).toHaveLength(1)
    expect(c.send({ type: 'resume' }).final).toEqual({ type: 'done' })
    expect(kinds(c.journal).slice(-2)).toEqual(['resumed', 'text'])
  })
})

describe('interruption', () => {
  test('closes the waiting calls, stops the turn, and ignores a late decision', () => {
    const c = conversation({
      model: () => callTool('k1', 'echo'),
      permission: () => ({ answer: 'pending' }),
    })
    c.send(hello)
    const stop = c.send({ type: 'interrupt' })
    expect(stop.final).toEqual({ type: 'done' })
    expect(kinds(stop.written)).toEqual(['tool_result', 'interrupted'])
    expect(c.requests).toHaveLength(1)
    expect(
      c.send({
        type: 'permission',
        callId: 'k1',
        decision: { answer: 'allow' },
        decidedBy: 'person',
      }).written,
    ).toEqual([])
    expect(c.runs).toEqual([])
  })

  test('lets a running background call deliver its outcome later', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('b1', 'job') : say('ok')),
      tool: () => 'later',
    })
    c.send(hello)
    const stop = c.send({ type: 'interrupt' })
    expect(stop.written).toEqual([])
    expect(stop.final).toEqual({ type: 'waiting', callIds: ['b1'] })
    expect(c.send({ type: 'tool_outcome', callId: 'b1', output: [] }).final).toEqual({
      type: 'done',
    })
  })

  test('writes nothing when nothing is going on', () => {
    const c = conversation({ model: () => say('Hi') })
    c.send(hello)
    expect(c.send({ type: 'interrupt' }).written).toEqual([])
  })
})

describe('free text and say', () => {
  test('say exists only in the private mode, and the harness answers it itself', () => {
    const direct = conversation({ model: () => say('Hi') })
    direct.send(hello)
    expect(direct.state.opened?.tools.map((t) => t.name)).not.toContain('say')

    const c = conversation(
      {
        model: (_, n) =>
          n === 0
            ? [{ type: 'text', text: 'thinking' }, ...callTool('s1', 'say', { text: 'Hello you' })]
            : say(''),
      },
      { freeText: 'private' },
    )
    c.send(hello)
    expect(c.state.opened?.tools.map((t) => t.name)).toContain('say')
    expect(c.runs).toEqual([])
    expect(textOf(last(c.journal, 'tool_result')?.output ?? [])).toBe('Said.')
  })

  test('in the private mode, a fixed tool named say is refused when the conversation opens', () => {
    const c = conversation(
      { model: () => say('Hi') },
      { freeText: 'private', tools: [{ ...either, name: 'say' }] },
    )
    expect(c.send(hello).failure).toMatchObject({ _tag: 'InvalidInput' })
    expect(c.journal).toEqual([])
  })

  test('in the direct mode, a call to say is a call to an unknown tool', () => {
    const c = conversation({
      model: (_, n) => (n === 0 ? callTool('s1', 'say', { text: 'x' }) : say('ok')),
    })
    c.send(hello)
    expect(last(c.journal, 'tool_result')?.isError).toBe(true)
  })
})

describe('tools', () => {
  test('a search result reads back as the tools it lists, and any other text as none', () => {
    const text = searchResult([either, job], 'runs either way')
    expect(readSearchResult(text)).toEqual([
      {
        name: 'either',
        description: 'Runs either way.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        modes: ['awaited', 'background'],
      },
    ])
    expect(readSearchResult(searchResult([job], 'nothing like it'))).toEqual([])
    expect(readSearchResult('{"name": "x"}')).toEqual([])
  })

  test('the open mode presents only search and call, whatever the application declares', () => {
    const c = conversation({ model: () => say('Hi') }, { toolMode: 'open' })
    c.send(hello)
    expect(c.requests[0]?.tools).toMatchObject([{ name: 'search_tools' }, { name: 'call_tool' }])
  })

  test('the tool list written when the conversation opened never changes', () => {
    const c = conversation({ model: () => say('Hi') })
    c.send(hello)
    const state = replay(c.journal)
    const accepted = accept(
      state,
      { type: 'message', parts: [{ type: 'text', text: 'again' }], at: c.now() },
      { conversationId: 'c1', freeText: 'private', toolMode: 'open', instructions: '', tools: [] },
    )
    expect('items' in accepted && kinds(accepted.items)).toEqual(['message'])
  })
})

describe('meta', () => {
  test('meta set by the application changes nothing the harness decides or writes', () => {
    const world = {
      model: (_: unknown, n: number) => (n === 0 ? callTool('k1', 'echo') : say('Done')),
    }
    const plain = conversation(world)
    const tagged = conversation(world)
    plain.send(hello, '2026-01-01T10:00:00.000Z')
    tagged.send(hello, '2026-01-01T10:00:00.000Z')
    tagged.journal = tagged.journal.map((i) => ({ ...i, meta: { pinned: true, label: i.kind } }))
    const message: InputBody = { type: 'message', parts: [{ type: 'text', text: 'More' }] }
    const a = plain.send(message, '2026-01-01T10:05:00.000Z')
    const b = tagged.send(message, '2026-01-01T10:05:00.000Z')
    expect(b.written).toEqual(a.written)
    expect(b.written.some((i) => 'meta' in i)).toBe(false)
    expect(JSON.stringify(tagged.requests)).not.toContain('pinned')
  })
})

describe('determinism', () => {
  test('the same journal and input give the same items, and replay survives JSON', () => {
    const world = {
      model: (_: unknown, n: number) =>
        n === 0 ? callTool('k1', 'echo', { text: 'a' }) : say('Done'),
    }
    const runs = [conversation(world), conversation(world)].map((c) => {
      c.send(hello, '2026-01-01T10:00:00.000Z')
      return c.journal
    })
    expect(runs[0]).toEqual(runs[1] as Item[])
    const journal = runs[0] as Item[]
    expect(replay(JSON.parse(JSON.stringify(journal)) as Item[])).toEqual(replay(journal))
  })

  test('the decision functions never write to the state they are given', () => {
    const c = conversation({ model: (_, n) => (n === 0 ? callTool('k1', 'echo') : say('Done')) })
    c.send(hello)
    const state = replay(c.journal)
    const frozen = JSON.stringify(state)
    next(state, c.now())
    record(state, { type: 'model_response', parts: say('x'), at: c.now() })
    accept(
      state,
      { type: 'interrupt', at: c.now() },
      { conversationId: 'c1', freeText: 'direct', toolMode: 'fixed', instructions: '', tools: [] },
    )
    expect(JSON.stringify(state)).toBe(frozen)
  })
})

describe('compaction', () => {
  test('summarizes the past past the threshold, and the next request starts with the summary', () => {
    const long = 'x'.repeat(200)
    const c = conversation(
      { model: (_, n) => (n % 2 === 0 ? callTool(`k${n}`, 'echo') : say(long)) },
      { limits: { compactAbove: 500 } },
    )
    c.send(hello)
    c.send({ type: 'message', parts: [{ type: 'text', text: long }] })
    c.send({ type: 'message', parts: [{ type: 'text', text: long }] })
    const compacted = last(c.journal, 'compacted')
    expect(compacted).toBeDefined()
    const view = c.requests.at(-1)?.view ?? []
    expect(view[0]).toMatchObject({ kind: 'summary' })
    // The range never splits a call from its result.
    const callIds = view.flatMap((e) => (e.kind === 'tool_call' ? [e.callId] : []))
    const resultIds = view.flatMap((e) => (e.kind === 'tool_result' ? [e.callId] : []))
    expect(resultIds.every((id) => callIds.includes(id))).toBe(true)
    // Nothing leaves the journal.
    expect(c.journal.filter((i) => i.kind === 'message')).toHaveLength(3)
  })
  test('context that waits for the next call does not open a turn, so the turn is kept whole', () => {
    const at = '2026-01-01T00:00:00.000Z'
    const long = [{ type: 'text' as const, text: 'x'.repeat(300) }]
    const items: Item[] = [
      { id: 'a', at, kind: 'message', parts: long },
      { id: 'r', at, kind: 'text', text: 'y'.repeat(300) },
      { id: 'b', at, kind: 'message', parts: long },
      { id: 'k', at, kind: 'tool_call', callId: 'k1', tool: 'echo', input: {}, mode: 'awaited' },
      { id: 'd', at, kind: 'context', role: 'user', trust: 'owner', parts: long, defer: true },
      { id: 'o', at, kind: 'tool_result', callId: 'k1', output: long },
    ]
    // The turn opened at `b`: only what came before it is summarized.
    expect(compactionRange(items, 500)).toEqual({ from: 'a', to: 'r' })
  })
})

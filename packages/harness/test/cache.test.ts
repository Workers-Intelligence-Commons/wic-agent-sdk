// The prompt-cache rule, checked on what a provider receives: across a conversation, every model
// request starts with the previous one, except across a compaction. The conversation goes through
// every kind of input and call, and each request is also encoded with the Open Responses codec, so
// the rule is checked on the provider's own format too.

import { describe, expect, test } from 'bun:test'
import { Stream } from 'effect'

import {
  type AssistantPart,
  createHarness,
  type HarnessOptions,
  type InputBody,
  journalViolations,
  memoryJournal,
  type ModelEvent,
  type ModelRequest,
  toolsFromPromise,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'
import {
  type OpenResponsesRequest,
  toOpenResponsesRequest,
} from '@workers-intelligence-commons/harness/codecs'
import { rulesPermissions } from '@workers-intelligence-commons/harness/permissions'

const tool = (name: string, modes: ToolSpec['modes'], annotations = {}): ToolSpec => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  modes,
  annotations,
})
const TOOLS = [
  tool('echo', ['awaited'], { readOnlyHint: true }),
  tool('job', ['background']),
  tool('either', ['awaited', 'background']),
  tool('guarded', ['awaited'], { destructiveHint: true }),
]

const text = (t: string): AssistantPart => ({ type: 'text', text: t })
const call = (callId: string, name: string, input: unknown = {}): AssistantPart => ({
  type: 'tool_call',
  callId,
  tool: name,
  input,
})
const message = (t: string): InputBody => ({ type: 'message', parts: [{ type: 'text', text: t }] })
const long = (n: number) => `${n} ${'word '.repeat(60)}`

const isSummaryRequest = (request: ModelRequest) => {
  const last = request.view.at(-1)
  return (
    last?.kind === 'context' &&
    last.parts.some((p) => p.type === 'text' && p.text.startsWith('Summarize'))
  )
}

type Sent = { request: ModelRequest; body: OpenResponsesRequest; compactions: number }

function conversation(answers: AssistantPart[][], options: Partial<HarnessOptions> = {}) {
  const journal = memoryJournal()
  const sent: Sent[] = []
  let n = 0
  const harness = createHarness({
    instructions: 'Be brief.',
    freeText: 'private',
    model: {
      contextSize: 1_000_000,
      reasoningLevels: ['off', 'high'],
      stream: (request) =>
        Stream.suspend(() => {
          const body = toOpenResponsesRequest(request, { model: 'm', provider: 'p' })
          if ('_tag' in body) throw new Error(`tool name refused: ${body.name}`)
          const compactions = journal.items('c1').filter((i) => i.kind === 'compacted').length
          sent.push({ request, body, compactions })
          const parts = isSummaryRequest(request)
            ? [text(`SUMMARY ${compactions + 1}`)]
            : (answers[n++] ?? [text(long(n))])
          return Stream.fromIterable(parts.map((part): ModelEvent => ({ type: 'part', part })))
        }),
    },
    tools: toolsFromPromise({
      list: () => TOOLS,
      run: async (request) =>
        request.tool === 'job' || request.mode === 'background'
          ? { type: 'running' }
          : { type: 'done', output: [{ type: 'text', text: `ran ${request.tool}` }] },
    }),
    permissions: rulesPermissions({
      rules: [
        // Never asked: `say` does not go through the permissions port.
        { tool: 'say', answer: 'deny', reason: 'say must not reach the port', name: 'say' },
        { annotations: { destructiveHint: true }, answer: 'pending' },
        { answer: 'allow', name: 'default' },
      ],
      otherwise: { answer: 'deny', reason: 'unreachable' },
    }),
    journal,
    ...options,
  })
  let clock = Date.parse('2026-03-01T00:00:00.000Z')
  const send = async (body: InputBody) => {
    const at = new Date((clock += 1000)).toISOString()
    const events = []
    for await (const event of harness.send('c1', { ...body, at } as never)) events.push(event)
    const last = events.at(-1)
    if (last?.type !== 'final') throw new Error(`send ended with ${JSON.stringify(last)}`)
    return last.final
  }
  return { send, sent, items: () => journal.items('c1') }
}

/**
 * Every request starts with the one before it, unless a compaction lies between them: the summary
 * request, which sends the range to summarize, and the first request after the compaction.
 * Instructions and tools never change.
 */
function expectCacheRule(sent: readonly Sent[]) {
  expect(sent.length).toBeGreaterThan(1)
  for (let n = 1; n < sent.length; n++) {
    const before = sent[n - 1] as Sent
    const after = sent[n] as Sent
    expect(after.body.instructions).toBe(before.body.instructions)
    expect(after.body.tools).toEqual(before.body.tools)
    expect(after.request.tools).toEqual(before.request.tools)
    const acrossCompaction =
      isSummaryRequest(after.request) ||
      isSummaryRequest(before.request) ||
      after.compactions > before.compactions
    if (acrossCompaction) continue
    expect(after.body.input.slice(0, before.body.input.length)).toEqual(before.body.input)
    expect(after.request.view.slice(0, before.request.view.length)).toEqual([
      ...before.request.view,
    ])
  }
}

describe('prompt cache', () => {
  test('every request starts with the previous one, except across a compaction', async () => {
    const reasoning: AssistantPart = {
      type: 'reasoning',
      text: 'hmm',
      opaque: { provider: 'p', data: { encrypted_content: 'E1' } },
    }
    const c = conversation(
      [
        [
          reasoning,
          text('thinking'),
          call('k1', 'echo', { text: 'a' }),
          call('s1', 'say', { text: 'Hi' }),
        ],
        [text('noted')],
        [call('b1', 'job')],
        [call('s2', 'say', { text: 'Started.' })],
        [text('')],
        [call('g1', 'guarded')],
        [call('e1', 'either', { background: true })],
        [text('waiting')],
        [call('s3', 'say', { text: 'The job is done.' })],
        [text('')],
        [text('fine')],
      ],
      { limits: { compactAbove: 2500 } },
    )
    expect(await c.send(message('Start'))).toEqual({ type: 'done' })
    await c.send({
      type: 'context',
      role: 'user',
      trust: 'untrusted',
      parts: [{ type: 'text', text: 'mail' }],
    })
    expect(
      await c.send({
        type: 'agent_message',
        agent: 'boss',
        trust: 'known',
        parts: [{ type: 'text', text: 'Do g' }],
      }),
    ).toEqual({ type: 'waiting', callIds: ['b1', 'g1'] })
    await c.send({
      type: 'permission',
      callId: 'g1',
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    await c.send({ type: 'tool_outcome', callId: 'b1', output: [{ type: 'text', text: '42' }] })
    await c.send({ type: 'tool_outcome', callId: 'e1', output: [{ type: 'text', text: 'e done' }] })
    for (let n = 1; n <= 16; n++) await c.send(message(long(n)))

    const items = c.items()
    expect(journalViolations(items)).toEqual([])
    const compactions = items.filter((i) => i.kind === 'compacted').length
    expect(compactions).toBeGreaterThan(1)
    expect(c.sent.filter((s) => s.compactions === compactions).length).toBeGreaterThan(1)
    // The opaque reasoning went back to its provider unchanged until it was compacted away.
    expect(c.sent[1]?.body.input).toContainEqual({
      type: 'reasoning',
      summary: [],
      encrypted_content: 'E1',
    })
    expectCacheRule(c.sent)
  })

  test('the rule holds in the open tool mode, and the requests say so', async () => {
    const c = conversation(
      [
        [call('k1', 'search_tools', { query: 'echo' })],
        [call('k2', 'call_tool', { name: 'echo', input: { text: 'x' } })],
        [call('s1', 'say', { text: 'Done.' })],
        [text('')],
      ],
      { toolMode: 'open' },
    )
    await c.send(message('Echo x'))
    await c.send(message('Again'))
    expect(c.sent.every((s) => s.request.toolSearch)).toBe(true)
    expect(c.sent[0]?.body.tools?.map((t) => t.name)).toEqual(['search_tools', 'call_tool', 'say'])
    expectCacheRule(c.sent)
  })

  test('a fixed tool list tells the model adapter that no tool search is in use', async () => {
    const c = conversation([[text('Hi')]], { freeText: 'direct' })
    await c.send(message('Hello'))
    expect(c.sent[0]?.request.toolSearch).toBe(false)
    expect(c.sent[0]?.body.tools?.map((t) => t.name)).toEqual(['echo', 'job', 'either', 'guarded'])
  })
})

describe('say', () => {
  test('in the private mode, say is answered by the harness without the permissions port', async () => {
    const c = conversation([
      [text('private thought'), call('s1', 'say', { text: 'Hello' })],
      [text('')],
    ])
    await c.send(message('Hi'))
    const items = c.items()
    expect(items.find((i) => i.kind === 'tool_call')).toMatchObject({
      tool: 'say',
      input: { text: 'Hello' },
    })
    expect(items.find((i) => i.kind === 'tool_result')).toMatchObject({
      output: [{ text: 'Said.' }],
    })
    expect(items.some((i) => i.kind === 'permission')).toBe(false)
  })
})

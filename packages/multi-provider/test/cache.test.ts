// The prompt-cache rule, checked on what each API sends: across a conversation, every request
// starts with the one before it, except across a compaction. A harness runs a conversation through
// every kind of input and call, and each of its model requests is encoded with every API.

import { describe, expect, test } from 'bun:test'
import { Stream } from 'effect'

import {
  type AssistantPart,
  createHarness,
  type InputBody,
  memoryJournal,
  type ModelEvent,
  type ModelRequest,
  toolsFromPromise,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'
import { rulesPermissions } from '@workers-intelligence-commons/harness/permissions'

import { API, type ApiName, type Compat } from '../src/index.ts'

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

type Sent = { request: ModelRequest; compactions: number }

/** The requests a conversation through every input and call sends to its model. */
async function conversation(): Promise<Sent[]> {
  const journal = memoryJournal()
  const sent: Sent[] = []
  const answers: AssistantPart[][] = [
    [
      {
        type: 'reasoning',
        text: 'hmm',
        opaque: { provider: 'p', data: { encrypted_content: 'E1' } },
      },
      text('thinking'),
      call('k1', 'echo', { text: 'a' }),
    ],
    [text('noted')],
    [call('b1', 'job')],
    [text('started')],
    [call('g1', 'guarded')],
    [text('waiting')],
    [text('fine')],
  ]
  let n = 0
  const harness = createHarness({
    instructions: 'Be brief.',
    model: {
      contextSize: 1_000_000,
      reasoningLevels: ['off', 'high'],
      stream: (request) =>
        Stream.suspend(() => {
          const compactions = journal.items('c1').filter((i) => i.kind === 'compacted').length
          sent.push({ request, compactions })
          const parts = isSummaryRequest(request)
            ? [text(`SUMMARY ${compactions + 1}`)]
            : (answers[n++] ?? [text(long(n))])
          return Stream.fromIterable(parts.map((part): ModelEvent => ({ type: 'part', part })))
        }),
    },
    tools: toolsFromPromise({
      list: () => TOOLS,
      run: async (request) =>
        request.tool === 'job'
          ? { type: 'running' }
          : { type: 'done', output: [{ type: 'text', text: `ran ${request.tool}` }] },
    }),
    permissions: rulesPermissions({
      rules: [
        { annotations: { destructiveHint: true }, answer: 'pending' },
        { answer: 'allow', name: 'default' },
      ],
      otherwise: { answer: 'deny', reason: 'unreachable' },
    }),
    journal,
    limits: { compactAbove: 2500 },
  })
  let clock = Date.parse('2026-03-01T00:00:00.000Z')
  const send = async (body: InputBody) => {
    const at = new Date((clock += 1000)).toISOString()
    for await (const _ of harness.send('c1', { ...body, at } as never)) {
      // Only the requests matter here.
    }
  }
  await send(message('Start'))
  await send({
    type: 'context',
    role: 'user',
    trust: 'untrusted',
    parts: [{ type: 'text', text: 'mail' }],
  })
  await send({
    type: 'agent_message',
    agent: 'boss',
    trust: 'known',
    parts: [{ type: 'text', text: 'Do g' }],
  })
  await send({
    type: 'permission',
    callId: 'g1',
    decision: { answer: 'allow' },
    decidedBy: 'person',
  })
  await send({ type: 'tool_outcome', callId: 'b1', output: [{ type: 'text', text: '42' }] })
  for (let i = 1; i <= 20; i++) await send(message(long(i)))
  return sent
}

/** Removes the cache markers, which say where the provider caches and are not cached themselves. */
const unmarked = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(unmarked)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== 'cache_control')
            .map(([k, v]) => [k, unmarked(v)]),
        )
      : value

/**
 * What a request opens with, which never changes, and the sequence that follows it, flattened to
 * blocks where the API groups them into messages.
 */
function shape(
  api: ApiName,
  body: Record<string, unknown>,
): { fixed: unknown; sequence: unknown[] } {
  const b = unmarked(body) as Record<string, unknown>
  switch (api) {
    case 'responses':
      return { fixed: [b.instructions, b.tools], sequence: b.input as unknown[] }
    case 'chat-completions':
      return { fixed: b.tools, sequence: b.messages as unknown[] }
    case 'anthropic-messages':
      return {
        fixed: [b.system, b.tools],
        sequence: (b.messages as { role: string; content: unknown[] }[]).flatMap((m) =>
          m.content.map((block) => ({ role: m.role, block })),
        ),
      }
    case 'gemini':
      return {
        fixed: [b.systemInstruction, b.tools],
        sequence: (b.contents as { role: string; parts: unknown[] }[]).flatMap((c) =>
          c.parts.map((part) => ({ role: c.role, part })),
        ),
      }
  }
}

/** A request in an API's format, then shaped for the comparison. */
function encodeWith(api: ApiName, compat: Compat, request: ModelRequest) {
  const body = API[api].encode(request, {
    model: { id: 'm', api, contextSize: 1_000_000, reasoningLevels: [] },
    // The scripted reasoning is written for the Responses API only.
    opaqueKey: api === 'responses' ? 'p' : 'elsewhere',
    compat,
  })
  if ('_tag' in body) throw new Error(`refused: ${body.name}`)
  return shape(api, body)
}

const VARIANTS: { api: ApiName; compat: Compat }[] = [
  { api: 'responses', compat: {} },
  { api: 'chat-completions', compat: {} },
  { api: 'chat-completions', compat: { cacheControl: true, reasoningField: 'reasoning' } },
  { api: 'anthropic-messages', compat: {} },
  { api: 'gemini', compat: {} },
]

describe('prompt cache', async () => {
  const sent = await conversation()

  test('the conversation compacts, and sends several requests after a compaction', () => {
    const after = sent.filter(
      (s, i) =>
        s.compactions > 0 &&
        s.compactions === sent[i - 1]?.compactions &&
        !isSummaryRequest(s.request),
    )
    expect(after.length).toBeGreaterThan(1)
  })

  for (const { api, compat } of VARIANTS) {
    test(`${api}${compat.cacheControl ? ' with cache markers' : ''}: every request starts with the previous one, except across a compaction`, () => {
      for (let n = 1; n < sent.length; n++) {
        const before = sent[n - 1] as Sent
        const after = sent[n] as Sent
        const b = encodeWith(api, compat, before.request)
        const a = encodeWith(api, compat, after.request)
        expect(a.fixed).toEqual(b.fixed)
        const acrossCompaction =
          isSummaryRequest(after.request) ||
          isSummaryRequest(before.request) ||
          after.compactions > before.compactions
        if (acrossCompaction) continue
        expect(a.sequence.slice(0, b.sequence.length)).toEqual(b.sequence)
      }
    })
  }

  test('the opaque reasoning goes back to its provider unchanged', () => {
    const body = API.responses.encode(sent[1]?.request as ModelRequest, {
      model: { id: 'm', api: 'responses', reasoningLevels: [] },
      opaqueKey: 'p',
      compat: {},
    })
    expect((body as { input: unknown[] }).input).toContainEqual({
      type: 'reasoning',
      summary: [],
      encrypted_content: 'E1',
    })
  })

  test('Anthropic marks the end of the fixed part and the last block, and no other', () => {
    const body = API['anthropic-messages'].encode(sent.at(-1)?.request as ModelRequest, {
      model: { id: 'm', api: 'anthropic-messages', reasoningLevels: [] },
      opaqueKey: 'elsewhere',
      compat: {},
    }) as { system: object[]; tools: object[]; messages: { content: object[] }[] }
    const marked = JSON.stringify(body).split('"cache_control"').length - 1
    expect(marked).toBe(2)
    expect(body.system.at(-1)).toMatchObject({ cache_control: { type: 'ephemeral' } })
    expect(body.messages.at(-1)?.content.at(-1)).toMatchObject({
      cache_control: { type: 'ephemeral' },
    })
  })
})

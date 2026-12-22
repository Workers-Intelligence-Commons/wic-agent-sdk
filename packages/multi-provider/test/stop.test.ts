// A reply stopped through `send`'s `stop` signal, through the harness and this adapter, for each
// API: the provider streams part of a reply and then stays silent, the reply is stopped, and the
// next request must carry what had streamed as a reply that was stopped.

import { describe, expect, test } from 'bun:test'

import {
  createHarness,
  type Input,
  type Item,
  memoryJournal,
  permissionsFromPromise,
  toolsFromPromise,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'

import { type ApiName, genericProvider, multiProviderModel } from '../src/index.ts'
import { FIXTURES, sse } from './fixtures/streams.ts'
import { bodyOf, fakeFetch } from './support.ts'

const ECHO: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  modes: ['awaited'],
}

/**
 * A response that sends `text`, then nothing more without ever ending, as a provider still
 * thinking does. `read` settles once the reader asked for more than `text`.
 */
function silentAfter(text: string) {
  const { promise: read, resolve: markRead } = Promise.withResolvers<void>()
  let pulls = 0
  const response = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls++ === 0) {
            controller.enqueue(new TextEncoder().encode(text))
            return
          }
          markRead()
          return new Promise<void>(() => {})
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  return { response, read }
}

type Scenario = 'text' | 'reasoning' | 'tool_call'

/** What the provider streams before it falls silent, in each API's own events. */
const PARTIAL: Record<ApiName, Record<Scenario, string>> = {
  responses: {
    text: sse(
      [
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress' },
        },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'Hel' },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'lo wor' },
      ],
      true,
    ),
    reasoning: sse(
      [
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { id: 'rs_1', type: 'reasoning', summary: [] },
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'rs_1',
          output_index: 0,
          summary_index: 0,
          delta: 'Let me',
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'rs_1',
          output_index: 0,
          summary_index: 0,
          delta: ' think',
        },
      ],
      true,
    ),
    tool_call: sse(
      [
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'I will' },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: ' look.' },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'I will look.', annotations: [] }],
          },
        },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: {
            id: 'fc_1',
            type: 'function_call',
            status: 'in_progress',
            call_id: 'k1',
            name: 'echo',
            arguments: '',
          },
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_1',
          output_index: 1,
          delta: '{"text":"h',
        },
      ],
      true,
    ),
  },
  'chat-completions': {
    text: sse([
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] },
      { choices: [{ index: 0, delta: { content: 'lo wor' } }] },
    ]),
    reasoning: sse([
      { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Let me' } }] },
      { choices: [{ index: 0, delta: { reasoning_content: ' think' } }] },
    ]),
    tool_call: sse([
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'I will' } }] },
      { choices: [{ index: 0, delta: { content: ' look.' } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'k1',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"text":"h' },
                },
              ],
            },
          },
        ],
      },
    ]),
  },
  'anthropic-messages': {
    text: sse(
      [
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo wor' } },
      ],
      true,
    ),
    reasoning: sse(
      [
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Let me' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: ' think' },
        },
      ],
      true,
    ),
    tool_call: sse(
      [
        { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I will' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' look.' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'k1', name: 'echo', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"text":"h' },
        },
      ],
      true,
    ),
  },
  gemini: {
    text: sse([
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }] },
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'lo wor' }] } }] },
    ]),
    reasoning: sse([
      {
        candidates: [
          { index: 0, content: { role: 'model', parts: [{ text: 'Let me', thought: true }] } },
        ],
      },
      {
        candidates: [
          { index: 0, content: { role: 'model', parts: [{ text: ' think', thought: true }] } },
        ],
      },
    ]),
    // Gemini sends a call whole, in one event; the response goes on after it.
    tool_call: sse([
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'I will' }] } }] },
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: ' look.' }] } }] },
      {
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts: [{ functionCall: { id: 'k1', name: 'echo', args: { text: 'hi' } } }],
            },
          },
        ],
      },
    ]),
  },
}

const APIS: ApiName[] = ['responses', 'chat-completions', 'anthropic-messages', 'gemini']

/** What a stopped reply leaves in the journal, and how each API must carry it. */
const EXPECTED: Record<
  Scenario,
  { streamed: string; item: Pick<Item & { kind: 'text' | 'reasoning' }, 'kind' | 'text'> }
> = {
  text: { streamed: 'Hello wor', item: { kind: 'text', text: 'Hello wor' } },
  reasoning: { streamed: 'Let me think', item: { kind: 'reasoning', text: 'Let me think' } },
  tool_call: { streamed: 'I will look.', item: { kind: 'text', text: 'I will look.' } },
}

/** A harness on a provider of `api` that needs no credential, reached through `fetch`. */
function harnessOn(api: ApiName, fetch: typeof globalThis.fetch, runs: string[]) {
  // `genericProvider` speaks Chat Completions or Responses only: its one endpoint moves to `api`.
  const provider = {
    ...genericProvider({
      id: 'local',
      name: 'Local server',
      baseUrl: 'http://serving.test/v1',
      api: 'responses',
      models: [{ id: 'm', api, contextSize: 32_000, reasoningLevels: ['off', 'high'] }],
    }),
    endpoints: { [api]: 'http://serving.test/v1' },
  }
  const model = multiProviderModel({
    provider,
    way: 'default',
    model: 'm',
    credential: () => {
      throw new Error('this provider takes no credential')
    },
    fetch,
    retryDelayMs: 1,
  })
  if ('_tag' in model) throw new Error(`refused: ${JSON.stringify(model)}`)
  const journal = memoryJournal()
  const harness = createHarness({
    model,
    tools: toolsFromPromise({
      list: () => [ECHO],
      run: async (request) => {
        runs.push(request.callId)
        return { type: 'done', output: [{ type: 'text', text: 'ran' }] }
      },
    }),
    permissions: permissionsFromPromise({
      check: () => ({ answer: 'allow', decidedBy: 'test' }),
    }),
    journal,
  })
  return { harness, journal }
}

const message = (text: string, at: string): Input => ({
  type: 'message',
  parts: [{ type: 'text', text }],
  at,
})

/** The texts of a message's content, a string or a list of blocks. */
const texts = (content: unknown): string[] =>
  typeof content === 'string'
    ? [content]
    : ((content as { text?: string }[] | null) ?? []).flatMap((c) =>
        c.text !== undefined ? [c.text] : [],
      )

/** Text and roles of a request body, flattened to one entry per block, in each API's terms. */
function sequenceOf(api: ApiName, body: Record<string, unknown>) {
  type Entry = { role: string; text?: string; call?: true }
  const out: Entry[] = []
  switch (api) {
    case 'responses':
      for (const item of body.input as Record<string, unknown>[]) {
        if (item.type === 'message') {
          for (const t of texts(item.content)) out.push({ role: String(item.role), text: t })
        } else if (item.type === 'function_call') out.push({ role: 'assistant', call: true })
      }
      break
    case 'chat-completions':
      for (const m of body.messages as Record<string, unknown>[]) {
        for (const t of texts(m.content)) {
          if (t !== '') out.push({ role: String(m.role), text: t })
        }
        if (m.tool_calls) out.push({ role: 'assistant', call: true })
      }
      break
    case 'anthropic-messages':
      for (const m of body.messages as { role: string; content: Record<string, unknown>[] }[]) {
        for (const block of m.content) {
          if (block.type === 'text') out.push({ role: m.role, text: String(block.text) })
          if (block.type === 'tool_use') out.push({ role: m.role, call: true })
        }
      }
      break
    case 'gemini':
      for (const c of body.contents as { role: string; parts: Record<string, unknown>[] }[]) {
        for (const part of c.parts) {
          if (typeof part.text === 'string') out.push({ role: c.role, text: part.text })
          if (part.functionCall) out.push({ role: c.role, call: true })
        }
      }
      break
  }
  return out
}

const ASSISTANT: Record<ApiName, string> = {
  responses: 'assistant',
  'chat-completions': 'assistant',
  'anthropic-messages': 'assistant',
  gemini: 'model',
}
/** Where the note that follows a stopped reply goes: with the authority of instructions. */
const NOTE: Record<ApiName, string> = {
  responses: 'developer',
  'chat-completions': 'user',
  'anthropic-messages': 'user',
  gemini: 'user',
}

describe('a stopped reply', () => {
  for (const api of APIS) {
    for (const scenario of ['text', 'reasoning', 'tool_call'] as const) {
      test(`${api}, stopped mid-${scenario}: kept in the journal and carried by the next request`, async () => {
        const silent = silentAfter(PARTIAL[api][scenario])
        const { fetch, calls } = fakeFetch([silent.response, FIXTURES[api]('text', false)])
        const runs: string[] = []
        const { harness, journal } = harnessOn(api, fetch, runs)
        const stop = new AbortController()
        const expected = EXPECTED[scenario]

        let shown = ''
        let final: unknown
        for await (const event of harness.send('c1', message('Hi', '2026-05-01T10:00:00.000Z'), {
          stop: stop.signal,
        })) {
          if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
            shown += event.text
            if (shown === expected.streamed) {
              // The whole partial reply was read from the provider, which now stays silent.
              await silent.read
              await Bun.sleep(20)
              stop.abort()
            }
          }
          if (event.type === 'final') final = event.final
          if (event.type === 'failed') throw new Error(`failed: ${event.failure._tag}`)
        }
        expect(final).toEqual({ type: 'done' })

        // The journal keeps what was shown, marked as stopped, and no call of the reply.
        const written = journal.items('c1')
        const reply: Item[] = written.filter(
          (i) => i.kind === 'text' || i.kind === 'reasoning' || i.kind === 'tool_call',
        )
        expect(reply).toEqual([
          expect.objectContaining({ ...expected.item, stopped: true }) as Item,
        ])
        expect(runs).toEqual([])

        // An interrupt sent after the stop, as an application may still send, writes nothing.
        const before = written.length
        for await (const _ of harness.send('c1', {
          type: 'interrupt',
          at: '2026-05-01T10:00:01.000Z',
        })) {
          // Only the journal matters.
        }
        expect(journal.items('c1').length).toBe(before)

        for await (const _ of harness.send('c1', message('Go on', '2026-05-01T10:00:02.000Z'))) {
          // Only the request matters.
        }
        expect(calls.length).toBe(2)
        const sequence = sequenceOf(api, bodyOf(calls[1]!))
        const note = sequence.find((e) => e.text?.startsWith('Your reply above was stopped'))
        expect(note?.role).toBe(NOTE[api])
        if (scenario === 'reasoning') {
          // No API takes back a reasoning without its provider's data: the note carries it.
          expect(note?.text).toContain('Let me think')
          expect(sequence.filter((e) => e.role === ASSISTANT[api])).toEqual([])
        } else {
          const said = sequence.findIndex(
            (e) => e.role === ASSISTANT[api] && e.text === expected.streamed,
          )
          expect(said).toBeGreaterThan(-1)
          expect(sequence[said + 1]).toBe(note!)
        }
        expect(sequence.some((e) => e.call)).toBe(false)
        expect(sequence.at(-1)).toEqual({ role: 'user', text: 'Go on' })
      })
    }
  }

  test('a reply that was not stopped is written and sent as before', async () => {
    for (const api of APIS) {
      const runFor = async (withStop: boolean) => {
        const { fetch, calls } = fakeFetch([
          FIXTURES[api]('text', false),
          FIXTURES[api]('text', false),
        ])
        const { harness, journal } = harnessOn(api, fetch, [])
        const stop = new AbortController()
        const options = withStop ? { stop: stop.signal } : undefined
        for await (const _ of harness.send(
          'c1',
          message('Hi', '2026-05-01T10:00:00.000Z'),
          options,
        )) {
          // Only the journal matters.
        }
        for await (const _ of harness.send(
          'c1',
          message('Again', '2026-05-01T10:00:01.000Z'),
          options,
        )) {
          // Only the request matters.
        }
        return { items: journal.items('c1'), second: bodyOf(calls[1]!) }
      }
      const plain = await runFor(false)
      const watched = await runFor(true)
      expect(watched).toEqual(plain)
      expect(plain.items.some((i) => 'stopped' in i)).toBe(false)
      expect(JSON.stringify(plain.second)).not.toContain('was stopped')
    }
  })
})

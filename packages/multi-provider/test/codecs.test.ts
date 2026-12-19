import { describe, expect, test } from 'bun:test'

import type { ModelRequest, ViewEntry } from '@workers-intelligence-commons/harness'

import { createResponsesDecoder, toResponsesRequest } from '../src/apis/responses.ts'
import { type Compat, createSseDecoder, isRetryableStatus, toTranscript } from '../src/index.ts'

const at = '2026-01-01T00:00:00.000Z'
const t = (text: string) => [{ type: 'text' as const, text }]
const request = (view: ViewEntry[], extra: Partial<ModelRequest> = {}): ModelRequest => ({
  conversationId: 'c1',
  instructions: 'Be brief.',
  tools: [],
  toolSearch: false,
  view,
  ...extra,
})
const options = { model: { id: 'wpt' }, opaqueKey: 'wic-serving', compat: {} }

describe('transcript', () => {
  test('labels what the person did not write, and gives a background outcome as an input', () => {
    const view: ViewEntry[] = [
      { kind: 'summary', text: 'Earlier.' },
      { id: 'm', at, kind: 'message', parts: t('Hi') },
      { id: 's', at, kind: 'context', role: 'system', trust: 'owner', parts: t('It is noon.') },
      { id: 'u', at, kind: 'context', role: 'user', trust: 'untrusted', parts: t('mail') },
      { id: 'a', at, kind: 'agent_message', agent: 'boss', trust: 'known', parts: t('go') },
      { id: 'x', at, kind: 'text', text: '' },
      { id: 'c', at, kind: 'tool_call', callId: 'b1', tool: 'job', input: {}, mode: 'background' },
      { id: 'r', at, kind: 'tool_result', callId: 'b1', output: t('receipt'), receipt: true },
      { id: 'o', at, kind: 'tool_outcome', callId: 'b1', output: t('42'), isError: true },
    ]
    expect(toTranscript(request(view))).toEqual([
      { type: 'developer', parts: t('Summary of the conversation so far:\nEarlier.') },
      { type: 'user', parts: t('Hi') },
      { type: 'developer', parts: t('It is noon.') },
      { type: 'user', parts: [...t('Context (trust: untrusted):'), ...t('mail')] },
      { type: 'user', parts: [...t('Message from agent boss (trust: known):'), ...t('go')] },
      { type: 'tool_call', callId: 'b1', tool: 'job', input: {} },
      { type: 'tool_result', callId: 'b1', tool: 'job', output: t('receipt'), isError: false },
      {
        type: 'user',
        parts: [...t('The background call b1 to job failed. Its outcome:'), ...t('42')],
      },
    ])
  })
})

describe('Responses request', () => {
  test('sends the whole view, statelessly, and reasoning data only to its own provider', () => {
    const view: ViewEntry[] = [
      { id: 'm', at, kind: 'message', parts: t('Tidy up') },
      {
        id: 'r1',
        at,
        kind: 'reasoning',
        text: 'thinking',
        opaque: { provider: 'wic-serving', data: { encrypted_content: 'abc' } },
      },
      {
        id: 'r2',
        at,
        kind: 'reasoning',
        opaque: { provider: 'elsewhere', data: { encrypted_content: 'zzz' } },
      },
      { id: 'a', at, kind: 'text', text: 'Looking.' },
      {
        id: 'c',
        at,
        kind: 'tool_call',
        callId: 'k1',
        tool: 'read',
        input: { p: 1 },
        mode: 'awaited',
      },
      { id: 'o', at, kind: 'tool_result', callId: 'k1', output: t('content') },
    ]
    const tools = [
      { name: 'read', description: 'Reads.', inputSchema: {}, modes: ['awaited' as const] },
    ]
    const body = toResponsesRequest(request(view, { tools }), options)
    if ('_tag' in body) throw new Error('refused')
    expect(body).toMatchObject({
      model: 'wpt',
      instructions: 'Be brief.',
      stream: true,
      store: false,
    })
    expect(body).not.toHaveProperty('previous_response_id')
    expect(body.tools).toEqual([
      { type: 'function', name: 'read', description: 'Reads.', parameters: {}, strict: false },
    ])
    expect(body.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Tidy up' }] },
      { type: 'reasoning', summary: [], encrypted_content: 'abc' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looking.' }] },
      { type: 'function_call', call_id: 'k1', name: 'read', arguments: '{"p":1}' },
      {
        type: 'function_call_output',
        call_id: 'k1',
        output: [{ type: 'input_text', text: 'content' }],
      },
    ])
  })

  test('gives a provider that takes plain items its own reasoning back, as it came', () => {
    const compat = { plainItems: true }
    const decoder = createResponsesDecoder({ opaqueKey: 'plain', compat })
    const item = {
      type: 'reasoning',
      id: 'rs1',
      summary: [],
      content: [
        { type: 'reasoning_text', text: 'h' },
        { type: 'reasoning_text', text: 'mm' },
      ],
      encrypted_content: null,
    }
    const chunks = decoder.push({
      data: { type: 'response.completed', response: { output: [item] } },
    })
    const part = chunks[0]?.type === 'part' ? chunks[0].part : undefined
    if (part?.type !== 'reasoning' || !part.opaque) throw new Error('no reasoning kept')
    const image = {
      type: 'file' as const,
      mediaType: 'image/png',
      uri: 'data:image/png;base64,AA',
      sha256: 'x',
    }
    const view: ViewEntry[] = [
      { id: 'm', at, kind: 'message', parts: [...t('Look'), image] },
      { id: 'r', at, kind: 'reasoning', text: 'hmm', opaque: part.opaque },
      { id: 'a', at, kind: 'text', text: 'Looking.' },
    ]
    const body = toResponsesRequest(request(view), { ...options, opaqueKey: 'plain', compat })
    if ('_tag' in body) throw new Error('refused')
    expect(body.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Look' },
          { type: 'input_image', image_url: 'data:image/png;base64,AA', detail: 'auto' },
        ],
      },
      {
        type: 'reasoning',
        id: 'rs1',
        summary: [],
        content: [
          { type: 'reasoning_text', text: 'h' },
          { type: 'reasoning_text', text: 'mm' },
        ],
      },
      { type: 'message', role: 'assistant', content: 'Looking.' },
    ])
  })

  test('keeps the identifier of a reasoning without plain text only where items go back whole', () => {
    const item = { type: 'reasoning', id: 'rs1', summary: [], encrypted_content: 'E' }
    const kept = (compat: Compat, encrypted_content: string | null) => {
      const [chunk] = createResponsesDecoder({ opaqueKey: 'p', compat }).push({
        data: {
          type: 'response.completed',
          response: { output: [{ ...item, encrypted_content }] },
        },
      })
      return chunk?.type === 'part' && chunk.part.type === 'reasoning'
        ? chunk.part.opaque?.data
        : undefined
    }
    expect(kept({ plainItems: true }, 'E')).toEqual({ id: 'rs1', encrypted_content: 'E' })
    expect(kept({}, 'E')).toEqual({ encrypted_content: 'E' })
    // An item that carries nothing to send back is not kept.
    expect(kept({ plainItems: true }, null)).toBeUndefined()
    expect(kept({}, null)).toBeUndefined()
  })

  test('sends the level of the request as an effort, keeping the summary setting', () => {
    const view: ViewEntry[] = [{ id: 'm', at, kind: 'message', parts: t('Hi') }]
    const effort = (reasoning?: 'off' | 'minimal' | 'high' | 'max', summary = false) => {
      const body = toResponsesRequest(request(view, reasoning ? { reasoning } : {}), {
        ...options,
        ...(summary
          ? { reasoning: 'low' as const, compat: { reasoningSummary: 'auto' as const } }
          : {}),
      })
      return '_tag' in body ? body : body.reasoning
    }
    expect(effort('high', true)).toEqual({ effort: 'high', summary: 'auto' })
    expect(effort(undefined, true)).toEqual({ effort: 'low', summary: 'auto' })
    expect(effort('off')).toEqual({ effort: 'none' })
    // The harness sends only levels the model states, and the API names them all
    // (https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create,
    // read 2026-12-14), so a level goes as it is.
    expect(effort('minimal')).toEqual({ effort: 'minimal' })
    expect(effort('max')).toEqual({ effort: 'max' })
  })

  test('returns a tool name the specification refuses as a value', () => {
    const tools = [
      { name: 'server.tool', description: '', inputSchema: {}, modes: ['awaited' as const] },
    ]
    expect(toResponsesRequest(request([], { tools }), options)).toEqual({
      _tag: 'ToolNameRefused',
      name: 'server.tool',
    })
  })
})

const sse = (events: object[]) =>
  events
    .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join('')

const decodeAll = (raw: string, cut: number) => {
  const s = createSseDecoder()
  const d = createResponsesDecoder({ opaqueKey: 'wic-serving' })
  const out = []
  // The network can cut a message anywhere.
  for (let i = 0; i < raw.length; i += cut) {
    for (const m of s.push(raw.slice(i, i + cut))) out.push(...d.push({ data: JSON.parse(m.data) }))
  }
  return out
}

describe('Responses stream', () => {
  test('gives the deltas, then each part whole, then the end', () => {
    const reasoning = {
      type: 'reasoning',
      id: 'rs1',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'hmm' }],
      encrypted_content: 'E',
    }
    const msg = {
      type: 'message',
      id: 'm1',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Reading.', annotations: [] }],
    }
    const fn = {
      type: 'function_call',
      id: 'f1',
      call_id: 'k1',
      name: 'read',
      arguments: '{"path":"a"}',
    }
    const raw = sse([
      { type: 'response.created', response: {} },
      { type: 'response.reasoning.delta', output_index: 0, delta: 'hmm' },
      { type: 'response.output_text.delta', output_index: 1, delta: 'Read' },
      { type: 'response.output_text.delta', output_index: 1, delta: 'ing.' },
      { type: 'acme:trace' },
      {
        type: 'response.completed',
        response: {
          output: [reasoning, msg, fn],
          usage: {
            input_tokens: 1200,
            output_tokens: 80,
            input_tokens_details: { cached_tokens: 1000 },
          },
        },
      },
    ])
    for (const cut of [1, 7, raw.length]) {
      expect(decodeAll(raw, cut)).toEqual([
        { type: 'reasoning_delta', text: 'hmm' },
        { type: 'text_delta', text: 'Read' },
        { type: 'text_delta', text: 'ing.' },
        {
          type: 'part',
          part: {
            type: 'reasoning',
            text: 'hmm',
            opaque: { provider: 'wic-serving', data: { encrypted_content: 'E' } },
          },
        },
        { type: 'part', part: { type: 'text', text: 'Reading.' } },
        {
          type: 'part',
          part: { type: 'tool_call', callId: 'k1', tool: 'read', input: { path: 'a' } },
        },
        { type: 'done', usage: { input: 200, output: 80, cacheRead: 1000, cacheWrite: 0 } },
      ])
    }
  })

  test('gives a provider failure and an early stop', () => {
    const failed = sse([
      { type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } },
    ])
    expect(decodeAll(failed, 3)).toEqual([
      { type: 'failed', code: 'server_error', message: 'boom', retryable: true },
    ])
    const cut = sse([
      {
        type: 'response.incomplete',
        response: { output: [], incomplete_details: { reason: 'max_output_tokens' } },
      },
    ])
    expect(decodeAll(cut, 5)).toEqual([
      { type: 'done', incomplete: 'max_output_tokens', cut: 'output_limit' },
    ])
  })

  test('the SSE decoder follows the standard: CRLF, comments, data over several lines', () => {
    const s = createSseDecoder()
    expect(s.push(': ping\r\nevent: a\r\ndata: 1\r\ndata: 2\r')).toEqual([])
    expect(s.push('\n\r\n')).toEqual([{ event: 'a', data: '1\n2' }])
  })
})

test('the statuses after which a request may succeed later', () => {
  expect([408, 409, 429, 500, 503].every(isRetryableStatus)).toBe(true)
  expect([400, 401, 403, 404, 422].some(isRetryableStatus)).toBe(false)
})

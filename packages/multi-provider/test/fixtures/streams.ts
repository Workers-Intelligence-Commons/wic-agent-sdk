// Recorded streams of each API for the scenarios of the model conformance suite, written from the
// formats the providers document (read 2026-12-14):
// - Responses: https://developers.openai.com/api/reference/resources/responses/streaming-events;
// - Chat Completions: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
//   and https://openrouter.ai/docs/api-reference/streaming;
// - Anthropic Messages: https://platform.claude.com/docs/en/build-with-claude/streaming;
// - Gemini: https://aistudio.google.com/api-reference/generate-content/stream-generate-content.
//
// `writes` says whether the provider reports tokens written to its cache; the `text` scenario
// counts 12 input tokens, 5 of them read from the cache and, when reported, 2 written to it.

import type { ModelScenario } from '@workers-intelligence-commons/testing'

import type { ApiName } from '../../src/index.ts'

/** SSE text of events, each with its `event:` name when the API names them. */
export const sse = (events: unknown[], named = false, tail = '') =>
  events
    .map(
      (e) =>
        `${named ? `event: ${(e as { type: string }).type}\n` : ''}data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`,
    )
    .join('') + tail

/** A body cut in two in the middle of an event, as the network may deliver it. */
export const halves = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(text)
      const half = Math.floor(bytes.length / 2)
      controller.enqueue(bytes.slice(0, half))
      controller.enqueue(bytes.slice(half))
      controller.close()
    },
  })

export const streamResponse = (text: string) =>
  new Response(halves(text), { headers: { 'content-type': 'text/event-stream' } })

/** A stream that opens with `first`, then repeats one event without end, until it is cancelled. */
export const endlessResponse = (event: string, first = '') => {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(event)
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (c) => {
        if (first) c.enqueue(encoder.encode(first))
      },
      pull: (c) => c.enqueue(bytes),
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

// Responses ------------------------------------------------------------------------------------

const responseMessage = (text: string) => ({
  id: 'msg_68f1a2',
  type: 'message',
  status: 'completed',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations: [] }],
})

const responseCall = (args: string, status = 'completed') => ({
  id: 'fc_68f1a3',
  type: 'function_call',
  status,
  call_id: 'k1',
  name: 'echo',
  arguments: args,
})

const responseShell = (status: string, output: unknown[], extra: object = {}) => ({
  id: 'resp_68f1a1',
  object: 'response',
  created_at: 1797250000,
  status,
  model: 'm',
  output,
  ...extra,
})

export function responses(scenario: ModelScenario, writes: boolean): () => Response {
  let n = 0
  const ev = (type: string, body: object = {}) => ({ type, sequence_number: n++, ...body })
  switch (scenario) {
    case 'text':
      return () =>
        streamResponse(
          sse(
            [
              ev('response.created', { response: responseShell('in_progress', []) }),
              ev('response.output_item.added', {
                output_index: 0,
                item: { ...responseMessage(''), status: 'in_progress', content: [] },
              }),
              ev('response.content_part.added', {
                item_id: 'msg_68f1a2',
                output_index: 0,
                content_index: 0,
                part: { type: 'output_text', text: '', annotations: [] },
              }),
              ev('response.output_text.delta', {
                item_id: 'msg_68f1a2',
                output_index: 0,
                content_index: 0,
                delta: 'Hel',
              }),
              ev('response.output_text.delta', {
                item_id: 'msg_68f1a2',
                output_index: 0,
                content_index: 0,
                delta: 'lo.',
              }),
              ev('response.output_text.done', {
                item_id: 'msg_68f1a2',
                output_index: 0,
                content_index: 0,
                text: 'Hello.',
              }),
              ev('response.output_item.done', { output_index: 0, item: responseMessage('Hello.') }),
              ev('response.completed', {
                response: responseShell('completed', [responseMessage('Hello.')], {
                  usage: {
                    input_tokens: 12,
                    input_tokens_details: {
                      cached_tokens: 5,
                      ...(writes ? { cache_write_tokens: 2 } : {}),
                    },
                    output_tokens: 3,
                    output_tokens_details: { reasoning_tokens: 0 },
                    total_tokens: 15,
                  },
                }),
              }),
            ],
            true,
          ),
        )
    case 'tool_call':
      return () =>
        streamResponse(
          sse(
            [
              ev('response.created', { response: responseShell('in_progress', []) }),
              ev('response.output_item.added', {
                output_index: 0,
                item: responseCall('', 'in_progress'),
              }),
              ev('response.function_call_arguments.delta', {
                item_id: 'fc_68f1a3',
                output_index: 0,
                delta: '{"text":',
              }),
              ev('response.function_call_arguments.delta', {
                item_id: 'fc_68f1a3',
                output_index: 0,
                delta: '"hi"}',
              }),
              ev('response.output_item.done', {
                output_index: 0,
                item: responseCall('{"text":"hi"}'),
              }),
              ev('response.completed', {
                response: responseShell('completed', [responseCall('{"text":"hi"}')]),
              }),
            ],
            true,
          ),
        )
    case 'failure':
      return () =>
        Response.json(
          {
            error: {
              message: "Invalid value: 'echo'.",
              type: 'invalid_request_error',
              param: 'tools',
              code: 'invalid_value',
            },
          },
          { status: 400 },
        )
    case 'cut_short':
      return () =>
        streamResponse(
          sse(
            [
              ev('response.created', { response: responseShell('in_progress', []) }),
              ev('response.output_item.added', {
                output_index: 0,
                item: responseCall('', 'in_progress'),
              }),
              ev('response.function_call_arguments.delta', {
                item_id: 'fc_68f1a3',
                output_index: 0,
                delta: '{"te',
              }),
              ev('response.incomplete', {
                response: responseShell('incomplete', [responseCall('{"te', 'incomplete')], {
                  incomplete_details: { reason: 'max_output_tokens' },
                  usage: { input_tokens: 12, output_tokens: 64 },
                }),
              }),
            ],
            true,
          ),
        )
    case 'endless':
      return () =>
        endlessResponse(
          sse(
            [
              {
                type: 'response.output_text.delta',
                item_id: 'msg',
                output_index: 0,
                delta: 'more ',
              },
            ],
            true,
          ),
        )
  }
}

// Chat Completions -----------------------------------------------------------------------------

const chunk = (choices: unknown[], extra: object = {}) => ({
  id: 'chatcmpl-9x1',
  object: 'chat.completion.chunk',
  created: 1797250000,
  model: 'm',
  choices,
  ...extra,
})

const choice = (delta: object, finish: string | null = null) => ({
  index: 0,
  delta,
  logprobs: null,
  finish_reason: finish,
})

export function chatCompletions(scenario: ModelScenario, writes: boolean): () => Response {
  switch (scenario) {
    case 'text':
      return () =>
        streamResponse(
          sse(
            [
              chunk([choice({ role: 'assistant', content: '' })]),
              chunk([choice({ content: 'Hel' })]),
              chunk([choice({ content: 'lo.' })]),
              chunk([choice({}, 'stop')]),
              chunk([], {
                usage: {
                  prompt_tokens: 12,
                  completion_tokens: 3,
                  total_tokens: 15,
                  prompt_tokens_details: {
                    cached_tokens: 5,
                    ...(writes ? { cache_write_tokens: 2 } : {}),
                  },
                  completion_tokens_details: { reasoning_tokens: 0 },
                },
              }),
              '[DONE]',
            ],
            false,
          ),
        )
    case 'tool_call':
      return () =>
        streamResponse(
          sse(
            [
              chunk([
                choice({
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      index: 0,
                      id: 'k1',
                      type: 'function',
                      function: { name: 'echo', arguments: '' },
                    },
                  ],
                }),
              ]),
              chunk([choice({ tool_calls: [{ index: 0, function: { arguments: '{"text"' } }] })]),
              chunk([choice({ tool_calls: [{ index: 0, function: { arguments: ':"hi"}' } }] })]),
              chunk([choice({}, 'tool_calls')]),
              '[DONE]',
            ],
            false,
          ),
        )
    case 'failure':
      return () =>
        Response.json(
          { error: { message: 'Invalid request.', type: 'invalid_request_error', code: null } },
          { status: 400 },
        )
    case 'cut_short':
      return () =>
        streamResponse(
          sse(
            [
              chunk([
                choice({
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'k1',
                      type: 'function',
                      function: { name: 'echo', arguments: '{"te' },
                    },
                  ],
                }),
              ]),
              chunk([choice({}, 'length')]),
              chunk([], { usage: { prompt_tokens: 12, completion_tokens: 64 } }),
              '[DONE]',
            ],
            false,
          ),
        )
    case 'endless':
      return () => endlessResponse(sse([chunk([choice({ content: 'more ' })])]))
  }
}

// Anthropic Messages ---------------------------------------------------------------------------

const start = (usage: object) => ({
  type: 'message_start',
  message: {
    id: 'msg_01XFDUDYJgAACzvnptvVoYEL',
    type: 'message',
    role: 'assistant',
    content: [],
    model: 'claude-sonnet-5-5',
    stop_reason: null,
    stop_sequence: null,
    usage,
  },
})

export function anthropicMessages(scenario: ModelScenario, writes: boolean): () => Response {
  switch (scenario) {
    case 'text':
      return () =>
        streamResponse(
          sse(
            [
              start({
                input_tokens: 5,
                cache_creation_input_tokens: writes ? 2 : 0,
                cache_read_input_tokens: 5,
                output_tokens: 1,
              }),
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              { type: 'ping' },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo.' } },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: 3 },
              },
              { type: 'message_stop' },
            ],
            true,
          ),
        )
    case 'tool_call':
      return () =>
        streamResponse(
          sse(
            [
              start({ input_tokens: 472, output_tokens: 2 }),
              {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'k1', name: 'echo', input: {} },
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '' },
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"text":' },
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: ' "hi"}' },
              },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { stop_reason: 'tool_use', stop_sequence: null },
                usage: { output_tokens: 89 },
              },
              { type: 'message_stop' },
            ],
            true,
          ),
        )
    case 'failure':
      return () =>
        Response.json(
          {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'messages: field required' },
            request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy',
          },
          { status: 400 },
        )
    case 'cut_short':
      return () =>
        streamResponse(
          sse(
            [
              start({ input_tokens: 12, output_tokens: 1 }),
              {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'k1', name: 'echo', input: {} },
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{"te' },
              },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { stop_reason: 'max_tokens', stop_sequence: null },
                usage: { output_tokens: 64 },
              },
              { type: 'message_stop' },
            ],
            true,
          ),
        )
    case 'endless':
      return () =>
        endlessResponse(
          sse(
            [
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'more ' },
              },
            ],
            true,
          ),
          sse(
            [
              start({ input_tokens: 12, output_tokens: 1 }),
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            ],
            true,
          ),
        )
  }
}

// Gemini ---------------------------------------------------------------------------------------

const candidate = (parts: unknown[], finishReason?: string) => ({
  content: { parts, role: 'model' },
  ...(finishReason ? { finishReason } : {}),
  index: 0,
})

const geminiChunk = (candidates: unknown[], usage?: object) => ({
  candidates,
  ...(usage ? { usageMetadata: usage } : {}),
  modelVersion: 'gemini-4-hydrogen',
  responseId: 'mJxOacr7Lq3Xz7IP9cGP2Ag',
})

export function gemini(scenario: ModelScenario): () => Response {
  switch (scenario) {
    case 'text':
      return () =>
        streamResponse(
          sse([
            geminiChunk([candidate([{ text: 'Hel' }])], {
              promptTokenCount: 12,
              totalTokenCount: 12,
            }),
            geminiChunk([candidate([{ text: 'lo.' }], 'STOP')], {
              promptTokenCount: 12,
              cachedContentTokenCount: 5,
              candidatesTokenCount: 3,
              totalTokenCount: 15,
            }),
          ]),
        )
    case 'tool_call':
      return () =>
        streamResponse(
          sse([
            geminiChunk(
              [
                candidate(
                  [
                    {
                      functionCall: { id: 'k1', name: 'echo', args: { text: 'hi' } },
                      thoughtSignature: 'Cq0CAdHtim',
                    },
                  ],
                  'STOP',
                ),
              ],
              { promptTokenCount: 40, candidatesTokenCount: 8, totalTokenCount: 48 },
            ),
          ]),
        )
    case 'failure':
      return () =>
        Response.json(
          {
            error: {
              code: 400,
              message: 'Invalid JSON payload received.',
              status: 'INVALID_ARGUMENT',
            },
          },
          { status: 400 },
        )
    case 'cut_short':
      return () =>
        streamResponse(
          sse([
            geminiChunk([candidate([{ text: 'I will call echo with {"te' }], 'MAX_TOKENS')], {
              promptTokenCount: 12,
              candidatesTokenCount: 64,
              totalTokenCount: 76,
            }),
          ]),
        )
    case 'endless':
      return () => endlessResponse(sse([geminiChunk([candidate([{ text: 'more ' }])])]))
  }
}

export const FIXTURES: Record<
  ApiName,
  (scenario: ModelScenario, writes: boolean) => () => Response
> = {
  responses,
  'chat-completions': chatCompletions,
  'anthropic-messages': anthropicMessages,
  gemini: (scenario) => gemini(scenario),
}

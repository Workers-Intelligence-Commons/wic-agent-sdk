// The Chat Completions API, as OpenAI defined it and as most providers and model servers serve it:
// request to body, streamed chunks to model events. Providers differ in where reasoning goes and
// how caching is asked for; `Compat` names those differences.

import type {
  AssistantPart,
  ModelRequest,
  ModelUsage,
  Part,
} from '@workers-intelligence-commons/harness'

import { toTranscript, type TranscriptEntry } from '../transcript.ts'
import type { Compat } from '../types.ts'
import {
  type Chunk,
  type CutReason,
  type Decoder,
  effortOf,
  type EncodeOptions,
  isObject,
  type ModelApi,
  parseArguments,
  pieces,
  textOf,
} from './api.ts'

type ContentPart =
  | { type: 'text'; text: string; cache_control?: CacheControl }
  | { type: 'image_url'; image_url: { url: string } }

type CacheControl = { type: 'ephemeral' }

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }

type Message =
  | { role: 'system' | 'developer' | 'user'; content: string | ContentPart[] }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: ToolCall[]
      reasoning_content?: string
      reasoning?: string
      reasoning_details?: unknown[]
    }
  | { role: 'tool'; tool_call_id: string; content: string | ContentPart[] }

/**
 * Opaque reasoning of a response: its text in the provider's reasoning field, and the reasoning
 * details some providers ask to receive back unchanged.
 */
export type ChatReasoningOpaque = { text?: string; details?: unknown[] }

const EPHEMERAL: CacheControl = { type: 'ephemeral' }

/**
 * Content of a message from the person or the application. With `cacheControl`, every content is
 * an array, so that the block a later request marks keeps its shape in every request.
 */
function userContent(parts: readonly Part[], compat: Compat): string | ContentPart[] {
  if (!compat.cacheControl && parts.every((p) => p.type === 'text')) return textOf(parts)
  return parts.map((p): ContentPart => {
    if (p.type === 'text') return { type: 'text', text: p.text }
    if (p.mediaType.startsWith('image/')) return { type: 'image_url', image_url: { url: p.uri } }
    return { type: 'text', text: textOf([p]) }
  })
}

type AssistantEntry = Extract<
  TranscriptEntry,
  { type: 'assistant_text' | 'reasoning' | 'tool_call' }
>

/**
 * One response as one assistant message, with only the reasoning of this model. A response that
 * keeps nothing once another model's reasoning is left out sends no message.
 */
function assistantMessage(
  entries: AssistantEntry[],
  options: Pick<EncodeOptions, 'opaqueKey' | 'compat'>,
): Message | undefined {
  const text: string[] = []
  const calls: ToolCall[] = []
  const reasoning: string[] = []
  const details: unknown[] = []
  for (const entry of entries) {
    if (entry.type === 'assistant_text') text.push(entry.text)
    else if (entry.type === 'tool_call') {
      calls.push({
        id: entry.callId,
        type: 'function',
        function: {
          name: entry.tool,
          arguments: typeof entry.input === 'string' ? entry.input : JSON.stringify(entry.input),
        },
      })
    } else if (entry.opaque?.provider === options.opaqueKey) {
      const data = entry.opaque.data as ChatReasoningOpaque
      if (data.text) reasoning.push(data.text)
      if (data.details) details.push(...data.details)
    }
  }
  if (text.length + calls.length + reasoning.length + details.length === 0) return undefined
  const field = options.compat.reasoningField ?? 'reasoning_content'
  return {
    role: 'assistant',
    // The API refuses a null content on a message without tool calls.
    content: text.length > 0 ? text.join('') : calls.length > 0 ? null : '',
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
    ...(reasoning.length > 0 ? { [field]: reasoning.join('') } : {}),
    ...(details.length > 0 ? { reasoning_details: details } : {}),
  }
}

/** The messages of a request. Each entry maps on its own, so the list only grows at its end. */
function messages(
  request: ModelRequest,
  options: Pick<EncodeOptions, 'opaqueKey' | 'compat'>,
): Message[] {
  const out: Message[] = []
  const { compat } = options
  if (request.instructions) {
    out.push({
      role: compat.systemRole ?? 'system',
      content: compat.cacheControl
        ? [{ type: 'text', text: request.instructions, cache_control: EPHEMERAL }]
        : request.instructions,
    })
  }
  let pending: AssistantEntry[] = []
  const flush = () => {
    const message = pending.length > 0 ? assistantMessage(pending, options) : undefined
    if (message) out.push(message)
    pending = []
  }
  for (const entry of toTranscript(request)) {
    switch (entry.type) {
      case 'assistant_text':
      case 'reasoning':
      case 'tool_call':
        pending.push(entry)
        break
      case 'user':
      case 'developer':
        // Not every server accepts a system message after the first one, so an entry read with
        // the authority of instructions goes as a message from the user, at its place.
        flush()
        out.push({ role: 'user', content: userContent(entry.parts, compat) })
        break
      case 'tool_result':
        flush()
        out.push({
          role: 'tool',
          tool_call_id: entry.callId,
          content: compat.cacheControl
            ? [{ type: 'text', text: textOf(entry.output) }]
            : textOf(entry.output),
        })
        break
    }
  }
  flush()
  return out
}

/** Marks the last text block of the request, where the provider caches up to. */
function markLast(list: Message[]): Message[] {
  for (let m = list.length - 1; m >= 0; m--) {
    const message = list[m] as Message
    if (message.role === 'assistant' || typeof message.content === 'string') continue
    const content = message.content
    for (let c = content.length - 1; c >= 0; c--) {
      const part = content[c] as ContentPart
      if (part.type !== 'text') continue
      const marked = [...content]
      marked[c] = { ...part, cache_control: EPHEMERAL }
      const copy = [...list]
      copy[m] = { ...message, content: marked } as Message
      return copy
    }
  }
  return list
}

export function toChatCompletionsRequest(
  request: ModelRequest,
  options: EncodeOptions,
): Record<string, unknown> {
  const { compat } = options
  const list = messages(request, options)
  const level = request.reasoning ?? options.reasoning
  const effort = compat.effortParam ?? 'reasoning_effort'
  return {
    model: options.model.id,
    messages: compat.cacheControl ? markLast(list) : list,
    ...(request.tools.length > 0
      ? {
          tools: request.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          })),
        }
      : {}),
    stream: true,
    stream_options: { include_usage: true },
    ...(level && effort === 'reasoning_effort' ? { reasoning_effort: effortOf(level) } : {}),
    ...(level && effort === 'reasoning' ? { reasoning: { effort: effortOf(level) } } : {}),
    ...(options.maxOutputTokens !== undefined
      ? { max_completion_tokens: options.maxOutputTokens }
      : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  }
}

type Usage = {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null
}

/** Chat Completions counts the cached tokens inside `prompt_tokens`. */
function toUsage(usage: Usage | null | undefined): ModelUsage | undefined {
  if (!usage) return undefined
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? 0
  const cacheWrite = usage.prompt_tokens_details?.cache_write_tokens ?? 0
  return {
    input: Math.max(0, (usage.prompt_tokens ?? 0) - cacheRead - cacheWrite),
    output: usage.completion_tokens ?? 0,
    cacheRead,
    cacheWrite,
  }
}

/** Finish reasons that mean the provider stopped early, and what they mean. */
export function cutReason(reason: string): CutReason | undefined {
  switch (reason) {
    case 'stop':
    case 'tool_calls':
    case 'function_call':
    case 'end_turn':
      return undefined
    case 'length':
      return 'output_limit'
    case 'content_filter':
    case 'refusal':
    case 'sensitive':
      return 'content_filter'
    default:
      return 'other'
  }
}

type Delta = {
  content?: string | null
  reasoning_content?: string | null
  reasoning?: string | null
  reasoning_details?: unknown[] | null
  tool_calls?: {
    index?: number
    id?: string
    function?: { name?: string; arguments?: string }
  }[]
}

type ChatChunk = {
  choices?: { delta?: Delta; finish_reason?: string | null }[]
  usage?: Usage | null
  error?: { code?: string | number | null; message?: string }
}

/**
 * Reasoning details as their pieces arrived, merged per index: the strings of an entry are joined
 * and its other fields take their last value.
 */
function mergeDetails(list: unknown[]): unknown[] {
  const merged: Record<string, unknown>[] = []
  const byIndex = new Map<unknown, Record<string, unknown>>()
  for (const raw of list) {
    if (!isObject(raw)) continue
    const key = raw.index ?? merged.length
    const into = byIndex.get(key)
    if (!into) {
      const copy = { ...raw }
      byIndex.set(key, copy)
      merged.push(copy)
      continue
    }
    for (const [field, value] of Object.entries(raw)) {
      const before = into[field]
      into[field] =
        typeof value === 'string' &&
        typeof before === 'string' &&
        field !== 'type' &&
        field !== 'id'
          ? before + value
          : value
    }
  }
  return merged
}

export function createChatCompletionsDecoder(options: {
  opaqueKey: string
  compat: Compat
}): Decoder {
  const field = options.compat.reasoningField ?? 'reasoning_content'
  const text = pieces()
  const reasoning = pieces()
  const details: unknown[] = []
  // Calls in the order they started. A delta names its call by `index`; some servers send only
  // the `id` of a new call, and nothing on the deltas that continue it.
  type Call = { order: number; id: string; name: string; args: ReturnType<typeof pieces> }
  const calls: Call[] = []
  const byIndex = new Map<number, Call>()
  const byId = new Map<string, Call>()
  let finish: string | undefined
  let usage: ModelUsage | undefined
  let finished = false

  const done = (): Chunk[] => {
    finished = true
    const counted = usage ? { usage } : {}
    const cut = cutReason(finish ?? 'stop')
    if (cut) return [{ type: 'done', incomplete: finish ?? 'unknown', cut, ...counted }]
    const parts: AssistantPart[] = []
    if (!reasoning.empty || details.length > 0) {
      const merged = mergeDetails(details)
      const opaque: ChatReasoningOpaque = {
        ...(!reasoning.empty ? { text: reasoning.text } : {}),
        ...(merged.length > 0 ? { details: merged } : {}),
      }
      parts.push({
        type: 'reasoning',
        ...(!reasoning.empty ? { text: reasoning.text } : {}),
        opaque: { provider: options.opaqueKey, data: opaque },
      })
    }
    if (!text.empty) parts.push({ type: 'text', text: text.text })
    for (const call of calls.toSorted((a, b) => a.order - b.order)) {
      parts.push({
        type: 'tool_call',
        callId: call.id,
        tool: call.name,
        input: parseArguments(call.args.text),
      })
    }
    return [...parts.map((part): Chunk => ({ type: 'part', part })), { type: 'done', ...counted }]
  }

  return {
    get finished() {
      return finished
    },
    end: () => (finished || finish === undefined ? [] : done()),
    push({ data }): Chunk[] {
      if (data === '[DONE]') return finish === undefined ? [] : done()
      const chunk = data as ChatChunk
      if (chunk.error) {
        finished = true
        const code = chunk.error.code
        return [
          {
            type: 'failed',
            code: code === null || code === undefined ? null : String(code),
            message: chunk.error.message ?? 'Provider error.',
            retryable: typeof code === 'number' ? code === 429 || code >= 500 : false,
            ...(usage ? { usage } : {}),
          },
        ]
      }
      const counted = toUsage(chunk.usage)
      if (counted) usage = counted
      const out: Chunk[] = []
      for (const choice of chunk.choices ?? []) {
        const delta = choice.delta ?? {}
        if (delta.content) {
          text.add(delta.content)
          out.push({ type: 'text_delta', text: delta.content })
        }
        const thought = delta[field]
        if (thought) {
          reasoning.add(thought)
          out.push({ type: 'reasoning_delta', text: thought })
        }
        if (delta.reasoning_details) details.push(...delta.reasoning_details)
        for (const call of delta.tool_calls ?? []) {
          let into =
            call.index !== undefined
              ? byIndex.get(call.index)
              : call.id
                ? byId.get(call.id)
                : calls.at(-1)
          if (!into) {
            into = { order: call.index ?? calls.length, id: '', name: '', args: pieces() }
            calls.push(into)
            if (call.index !== undefined) byIndex.set(call.index, into)
          }
          if (call.id) {
            into.id = call.id
            byId.set(call.id, into)
          }
          if (call.function?.name) into.name += call.function.name
          into.args.add(call.function?.arguments)
        }
        if (choice.finish_reason === 'error') {
          finished = true
          return [
            ...out,
            {
              type: 'failed',
              code: null,
              message: 'The provider failed mid-stream.',
              retryable: true,
              ...(usage ? { usage } : {}),
            },
          ]
        }
        if (choice.finish_reason) finish = choice.finish_reason
      }
      return out
    },
  }
}

export const chatCompletionsApi: ModelApi = {
  name: 'chat-completions',
  path: () => '/chat/completions',
  encode: toChatCompletionsRequest,
  decoder: createChatCompletionsDecoder,
}

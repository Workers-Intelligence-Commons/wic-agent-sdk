// The Anthropic Messages API (https://platform.claude.com/docs/en/build-with-claude/streaming, read
// 2026-12-14): request to body, streamed events to model events.
//
// Prompt cache: the request carries two explicit breakpoints of the four the API allows
// (https://platform.claude.com/docs/en/build-with-claude/prompt-caching, read 2026-12-14). One closes
// the instructions and the tools, which never change in a conversation; the other closes the last
// block of the request, so the next request reads everything before it from the cache. Only that
// marker moves from one request to the next: the blocks themselves never change.

import type {
  AssistantPart,
  ModelRequest,
  ModelUsage,
  Part,
} from '@workers-intelligence-commons/harness'

import { toTranscript } from '../transcript.ts'
import {
  type Chunk,
  type CutReason,
  dataUri,
  type Decoder,
  type EncodeOptions,
  isObject,
  type ModelApi,
  parseArguments,
  pieces,
  textOf,
  type ToolNameRefused,
} from './api.ts'

type CacheControl = { type: 'ephemeral' }
const EPHEMERAL: CacheControl = { type: 'ephemeral' }

type Block = Record<string, unknown> & { type: string }
type Message = { role: 'user' | 'assistant'; content: Block[] }

/** A thinking or redacted thinking block, kept whole, which goes back to its model unchanged. */
export type AnthropicReasoningOpaque = { block: Block }

/** Letters, digits, `_` and `-`, 128 at most: the tool names the API accepts. */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/

function contentBlocks(parts: readonly Part[]): Block[] {
  return parts.map((p): Block => {
    if (p.type === 'text') return { type: 'text', text: p.text }
    const data = dataUri(p.uri)
    const kind = p.mediaType.startsWith('image/')
      ? 'image'
      : p.mediaType === 'application/pdf'
        ? 'document'
        : undefined
    if (!kind) return { type: 'text', text: textOf([p]) }
    return {
      type: kind,
      source: data
        ? { type: 'base64', media_type: data.mediaType, data: data.data }
        : { type: 'url', url: p.uri },
    }
  })
}

/**
 * The messages of a request. Consecutive entries of the same role share one message, as the API
 * asks; each entry adds its own blocks, so the blocks only grow at their end.
 */
function messages(request: ModelRequest, opaqueKey: string): Message[] {
  const out: Message[] = []
  const add = (role: Message['role'], blocks: Block[]) => {
    if (blocks.length === 0) return
    const last = out.at(-1)
    if (last?.role === role) last.content.push(...blocks)
    else out.push({ role, content: blocks })
  }
  for (const entry of toTranscript(request)) {
    switch (entry.type) {
      case 'user':
      case 'developer':
        add('user', contentBlocks(entry.parts))
        break
      case 'assistant_text':
        add('assistant', [{ type: 'text', text: entry.text }])
        break
      case 'reasoning':
        if (entry.opaque?.provider === opaqueKey) {
          add('assistant', [{ ...(entry.opaque.data as AnthropicReasoningOpaque).block }])
        }
        break
      case 'tool_call':
        add('assistant', [
          {
            type: 'tool_use',
            id: entry.callId,
            name: entry.tool,
            // The API takes only an object; arguments that were not JSON were already reported.
            input: isObject(entry.input) ? entry.input : {},
          },
        ])
        break
      case 'tool_result':
        add('user', [
          {
            type: 'tool_result',
            tool_use_id: entry.callId,
            content: contentBlocks(entry.output),
            ...(entry.isError ? { is_error: true } : {}),
          },
        ])
        break
    }
  }
  return out
}

/** Thinking blocks take no breakpoint, so the last block that can is marked. */
function markLast(list: Message[]): void {
  for (let m = list.length - 1; m >= 0; m--) {
    const content = (list[m] as Message).content
    for (let b = content.length - 1; b >= 0; b--) {
      const block = content[b] as Block
      if (block.type === 'thinking' || block.type === 'redacted_thinking') continue
      content[b] = { ...block, cache_control: EPHEMERAL }
      return
    }
  }
}

export function toAnthropicRequest(
  request: ModelRequest,
  options: EncodeOptions,
): Record<string, unknown> | ToolNameRefused {
  const refused = request.tools.find((t) => !TOOL_NAME.test(t.name))
  if (refused) return { _tag: 'ToolNameRefused', name: refused.name }
  const tools: Record<string, unknown>[] = request.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }))
  const system: Block[] = request.instructions ? [{ type: 'text', text: request.instructions }] : []
  // The breakpoint after the fixed part: the instructions follow the tools in the cached prefix.
  const fixed: Record<string, unknown>[] = system.length > 0 ? system : tools
  if (fixed.length > 0) {
    fixed[fixed.length - 1] = {
      ...(fixed.at(-1) as Record<string, unknown>),
      cache_control: EPHEMERAL,
    }
  }
  const list = messages(request, options.opaqueKey)
  markLast(list)
  const level = request.reasoning ?? options.reasoning
  const thinking =
    options.compat.noThinking || !level
      ? {}
      : level === 'off'
        ? { thinking: { type: 'disabled' } }
        : {
            thinking: { type: 'adaptive', display: 'summarized' },
            output_config: { effort: level === 'minimal' ? 'low' : level },
          }
  return {
    model: options.model.id,
    max_tokens: options.maxOutputTokens ?? options.model.maxOutput ?? 32_000,
    stream: true,
    ...(system.length > 0 ? { system } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    messages: list,
    ...thinking,
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  }
}

type Usage = {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
}

/** The API counts the cached tokens apart from `input_tokens`. */
const toUsage = (usage: Usage): ModelUsage => ({
  input: usage.input_tokens ?? 0,
  output: usage.output_tokens ?? 0,
  cacheRead: usage.cache_read_input_tokens ?? 0,
  cacheWrite: usage.cache_creation_input_tokens ?? 0,
})

/** Stop reasons that mean the response stopped early, and what they mean. */
export function cutReason(reason: string): CutReason | undefined {
  switch (reason) {
    case 'end_turn':
    case 'tool_use':
    case 'stop_sequence':
      return undefined
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'output_limit'
    case 'refusal':
      return 'content_filter'
    default:
      return 'other'
  }
}

/** Error types after which the same request may succeed later. */
const RETRYABLE: ReadonlySet<string> = new Set([
  'overloaded_error',
  'api_error',
  'rate_limit_error',
  'timeout_error',
])

type Open =
  | { type: 'text'; text: ReturnType<typeof pieces> }
  | { type: 'thinking'; thinking: ReturnType<typeof pieces>; signature: string }
  | { type: 'redacted_thinking'; block: Block }
  | { type: 'tool_use'; id: string; name: string; json: ReturnType<typeof pieces> }

export function createAnthropicDecoder(options: { opaqueKey: string }): Decoder {
  const blocks = new Map<number, Open>()
  let usage: Usage = {}
  let stop: string | undefined
  let finished = false

  const part = (block: Open): AssistantPart | undefined => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text.text }
      case 'thinking': {
        const thinking = block.thinking.text
        const data: AnthropicReasoningOpaque = {
          block: { type: 'thinking', thinking, signature: block.signature },
        }
        return {
          type: 'reasoning',
          ...(thinking !== '' ? { text: thinking } : {}),
          opaque: { provider: options.opaqueKey, data },
        }
      }
      case 'redacted_thinking':
        return {
          type: 'reasoning',
          opaque: { provider: options.opaqueKey, data: { block: block.block } },
        }
      case 'tool_use':
        // The streamed JSON is parsed once, when the block is complete.
        return {
          type: 'tool_call',
          callId: block.id,
          tool: block.name,
          input: parseArguments(block.json.text),
        }
    }
  }

  return {
    get finished() {
      return finished
    },
    end: () => [],
    push({ data }): Chunk[] {
      const e = data as {
        type?: string
        index?: number
        message?: { usage?: Usage }
        content_block?: Block
        delta?: {
          type?: string
          text?: string
          thinking?: string
          signature?: string
          partial_json?: string
          stop_reason?: string | null
        }
        usage?: Usage
        error?: { type?: string; message?: string; details?: { error_code?: string } }
      }
      switch (e.type) {
        case 'message_start':
          usage = { ...usage, ...e.message?.usage }
          return []
        case 'content_block_start': {
          const b = e.content_block
          if (!b || e.index === undefined) return []
          if (b.type === 'text') blocks.set(e.index, { type: 'text', text: pieces() })
          else if (b.type === 'thinking') {
            blocks.set(e.index, { type: 'thinking', thinking: pieces(), signature: '' })
          } else if (b.type === 'redacted_thinking') {
            blocks.set(e.index, { type: 'redacted_thinking', block: b })
          } else if (b.type === 'tool_use') {
            blocks.set(e.index, {
              type: 'tool_use',
              id: String(b.id ?? ''),
              name: String(b.name ?? ''),
              json: pieces(),
            })
          }
          return []
        }
        case 'content_block_delta': {
          const block = e.index === undefined ? undefined : blocks.get(e.index)
          const d = e.delta
          if (!block || !d) return []
          if (d.type === 'text_delta' && block.type === 'text' && d.text) {
            block.text.add(d.text)
            return [{ type: 'text_delta', text: d.text }]
          }
          if (d.type === 'thinking_delta' && block.type === 'thinking' && d.thinking) {
            block.thinking.add(d.thinking)
            return [{ type: 'reasoning_delta', text: d.thinking }]
          }
          if (d.type === 'signature_delta' && block.type === 'thinking') {
            block.signature += d.signature ?? ''
          }
          if (d.type === 'input_json_delta' && block.type === 'tool_use')
            block.json.add(d.partial_json)
          return []
        }
        case 'message_delta':
          // Its counts are cumulative, so they replace the earlier ones.
          usage = {
            ...usage,
            ...Object.fromEntries(
              Object.entries(e.usage ?? {}).filter(([, v]) => v !== null && v !== undefined),
            ),
          }
          if (e.delta?.stop_reason) stop = e.delta.stop_reason
          return []
        case 'message_stop': {
          finished = true
          const counted = toUsage(usage)
          const cut = stop ? cutReason(stop) : undefined
          if (cut) return [{ type: 'done', incomplete: stop ?? 'unknown', cut, usage: counted }]
          const parts = [...blocks.entries()]
            .toSorted(([a], [b]) => a - b)
            .flatMap(([, b]) => {
              const p = part(b)
              return p ? [{ type: 'part' as const, part: p }] : []
            })
          return [...parts, { type: 'done', usage: counted }]
        }
        case 'error': {
          finished = true
          const code = e.error?.details?.error_code ?? e.error?.type ?? null
          return [
            {
              type: 'failed',
              code,
              message: e.error?.message ?? 'Provider error.',
              retryable: RETRYABLE.has(e.error?.type ?? ''),
              ...(Object.keys(usage).length > 0 ? { usage: toUsage(usage) } : {}),
            },
          ]
        }
        default:
          return []
      }
    },
  }
}

export const anthropicMessagesApi: ModelApi = {
  name: 'anthropic-messages',
  path: () => '/messages',
  encode: toAnthropicRequest,
  decoder: createAnthropicDecoder,
}

// The Responses API, as OpenAI, xAI and Mistral serve it and as the Open Responses specification,
// version 2026-04-24 (https://www.openresponses.org/specification), describes it: request to body,
// stream events to chunks. The provider keeps no state: each body carries `store: false` and the
// whole view, never `previous_response_id`.

import type {
  AssistantPart,
  ModelRequest,
  ModelUsage,
  Part,
  PresentedTool,
} from '@workers-intelligence-commons/harness'

import { toTranscript, type TranscriptEntry } from '../transcript.ts'
import type { Compat } from '../types.ts'
import {
  type Chunk,
  type CutReason,
  type Decoder,
  effortOf,
  type EncodeOptions,
  type ModelApi,
  parseArguments,
  type ToolNameRefused,
} from './api.ts'

type InputContent =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string; detail?: 'auto' }
  | { type: 'input_file'; file_url: string }

export type InputItem =
  | { type: 'message'; role: 'user' | 'developer'; content: InputContent[] }
  | {
      type: 'message'
      role: 'assistant'
      content: string | { type: 'output_text'; text: string }[]
    }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: InputContent[] }
  | {
      type: 'reasoning'
      id?: string
      summary: { type: 'summary_text'; text: string }[]
      content?: ReasoningText[]
      encrypted_content?: string
    }

type ReasoningText = { type: 'reasoning_text'; text: string }

export type FunctionTool = {
  type: 'function'
  name: string
  description: string
  parameters: unknown
  strict: false
}

export type ResponsesRequest = {
  model: string
  input: InputItem[]
  instructions?: string
  tools?: FunctionTool[]
  stream: true
  store: false
  include: ['reasoning.encrypted_content']
  reasoning?: { effort?: string; summary?: 'concise' | 'detailed' | 'auto' }
  max_output_tokens?: number
  temperature?: number
}

/** Opaque content of a reasoning item, kept as it is in the journal. */
export type ReasoningOpaque = {
  encrypted_content?: string
  summary?: { type: 'summary_text'; text: string }[]
  /** The item's identifier and plain text, kept for a provider that takes them back. */
  id?: string
  content?: ReasoningText[]
}

/** Letters, digits, `_` and `-`, 64 at most: the tool names the specification accepts. */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

const content = (parts: Part[], compat: Compat): InputContent[] =>
  parts.map((p) =>
    p.type === 'text'
      ? { type: 'input_text', text: p.text }
      : p.mediaType.startsWith('image/')
        ? {
            type: 'input_image',
            image_url: p.uri,
            ...(compat.plainItems ? { detail: 'auto' as const } : {}),
          }
        : { type: 'input_file', file_url: p.uri },
  )

const functionTool = (tool: PresentedTool): FunctionTool => ({
  type: 'function',
  name: tool.name,
  description: tool.description,
  parameters: tool.inputSchema,
  strict: false,
})

function inputItem(
  entry: TranscriptEntry,
  { opaqueKey, compat }: Pick<EncodeOptions, 'opaqueKey' | 'compat'>,
): InputItem | undefined {
  switch (entry.type) {
    case 'user':
    case 'developer':
      return { type: 'message', role: entry.type, content: content(entry.parts, compat) }
    case 'assistant_text':
      return {
        type: 'message',
        role: 'assistant',
        content: compat.plainItems ? entry.text : [{ type: 'output_text', text: entry.text }],
      }
    case 'reasoning': {
      const data = (entry.opaque?.provider === opaqueKey ? entry.opaque.data : undefined) as
        | ReasoningOpaque
        | undefined
      if (
        data?.encrypted_content === undefined &&
        data?.content === undefined &&
        (data?.summary?.length ?? 0) === 0
      )
        return
      return {
        type: 'reasoning',
        ...(data?.id !== undefined ? { id: data.id } : {}),
        summary: data?.summary ?? [],
        ...(data?.content !== undefined ? { content: data.content } : {}),
        ...(data?.encrypted_content !== undefined
          ? { encrypted_content: data.encrypted_content }
          : {}),
      }
    }
    case 'tool_call':
      return {
        type: 'function_call',
        call_id: entry.callId,
        name: entry.tool,
        arguments: typeof entry.input === 'string' ? entry.input : JSON.stringify(entry.input),
      }
    case 'tool_result':
      return {
        type: 'function_call_output',
        call_id: entry.callId,
        output: content(entry.output, compat),
      }
  }
}

/** The body of a Responses request, or the first tool name the specification refuses. */
export function toResponsesRequest(
  request: ModelRequest,
  options: Pick<
    EncodeOptions,
    'opaqueKey' | 'compat' | 'reasoning' | 'maxOutputTokens' | 'temperature'
  > & { model: { id: string } },
): ResponsesRequest | ToolNameRefused {
  const refused = request.tools.find((t) => !TOOL_NAME.test(t.name))
  if (refused) return { _tag: 'ToolNameRefused', name: refused.name }
  const input = toTranscript(request).flatMap((entry) => {
    const item = inputItem(entry, options)
    return item ? [item] : []
  })
  const level = request.reasoning ?? options.reasoning
  const summary = options.compat.reasoningSummary
  const reasoning = {
    ...(level ? { effort: effortOf(level) } : {}),
    ...(summary ? { summary } : {}),
  }
  return {
    model: options.model.id,
    input,
    ...(request.instructions ? { instructions: request.instructions } : {}),
    ...(request.tools.length > 0 ? { tools: request.tools.map(functionTool) } : {}),
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    ...(Object.keys(reasoning).length > 0 ? { reasoning } : {}),
    ...(options.maxOutputTokens !== undefined
      ? { max_output_tokens: options.maxOutputTokens }
      : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  }
}

type ResponseUsage = {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
}

/** Responses counts the cached tokens inside `input_tokens`. */
function toUsage(usage: ResponseUsage | null | undefined): ModelUsage | undefined {
  if (!usage) return undefined
  const cacheRead = usage.input_tokens_details?.cached_tokens ?? 0
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0
  return {
    input: Math.max(0, (usage.input_tokens ?? 0) - cacheRead - cacheWrite),
    output: usage.output_tokens ?? 0,
    cacheRead,
    cacheWrite,
  }
}

type OutputItem = {
  type?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: { type?: string; text?: string; refusal?: string }[]
  summary?: { type?: string; text?: string }[]
  encrypted_content?: string | null
}

function toPart(
  item: OutputItem,
  { opaqueKey, compat }: { opaqueKey: string; compat?: Compat },
): AssistantPart | undefined {
  switch (item.type) {
    case 'message': {
      const t = (item.content ?? [])
        .map((c) => (c.type === 'refusal' ? (c.refusal ?? '') : (c.text ?? '')))
        .join('')
      return { type: 'text', text: t }
    }
    case 'reasoning': {
      const raw = (item.content ?? []).map((c) => c.text ?? '').join('')
      const summary = (item.summary ?? []).map((s) => ({
        type: 'summary_text' as const,
        text: s.text ?? '',
      }))
      const shown = raw !== '' ? raw : summary.map((s) => s.text).join('\n\n')
      const texts = (item.content ?? []).flatMap((c) =>
        c.text ? [{ type: 'reasoning_text' as const, text: c.text }] : [],
      )
      const opaque: ReasoningOpaque = {
        ...(typeof item.encrypted_content === 'string'
          ? { encrypted_content: item.encrypted_content }
          : {}),
        ...(summary.length > 0 ? { summary } : {}),
        ...(compat?.plainItems && texts.length > 0 ? { content: texts } : {}),
      }
      const keeps = Object.keys(opaque).length > 0
      if (compat?.plainItems && keeps && item.id !== undefined) opaque.id = item.id
      return {
        type: 'reasoning',
        ...(shown !== '' ? { text: shown } : {}),
        ...(keeps ? { opaque: { provider: opaqueKey, data: opaque } } : {}),
      }
    }
    case 'function_call':
      return {
        type: 'tool_call',
        callId: item.call_id ?? item.id ?? '',
        tool: item.name ?? '',
        // The item arrives whole, so its arguments are parsed once.
        input: parseArguments(item.arguments),
      }
    default:
      // Items specific to a provider, prefixed by its name, are ignored, as the specification asks.
      return undefined
  }
}

/**
 * Error codes a failed response may carry, after which the same request may succeed later. Other
 * codes describe the request itself.
 */
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'server_error',
  'rate_limit_exceeded',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable',
])

/** Why the provider stopped a response early, as the harness names it. */
export const cutReason = (reason: string): CutReason =>
  reason === 'max_output_tokens'
    ? 'output_limit'
    : reason === 'content_filter'
      ? 'content_filter'
      : 'other'

/** A failed response, which may succeed later when its code says so. */
const failed = (code: string | null | undefined, message: string, usage?: ModelUsage): Chunk => ({
  type: 'failed',
  code: code ?? null,
  message,
  retryable: code !== null && code !== undefined && RETRYABLE_CODES.has(code),
  ...(usage ? { usage } : {}),
})

/** Decodes the stream events of one response; each event gives zero or more chunks. */
export function createResponsesDecoder(options: { opaqueKey: string; compat?: Compat }): Decoder {
  const items = new Map<number, OutputItem>()
  let finished = false

  const parts = (output: OutputItem[] | undefined): Chunk[] => {
    const list = output ?? [...items.entries()].toSorted(([a], [b]) => a - b).map(([, i]) => i)
    return list.flatMap((i) => {
      const part = toPart(i, options)
      return part ? [{ type: 'part' as const, part }] : []
    })
  }

  return {
    get finished() {
      return finished
    },
    end: () => [],
    push({ data }): Chunk[] {
      const e = data as {
        type?: string
        delta?: string
        output_index?: number
        item?: OutputItem | null
        response?: {
          output?: OutputItem[]
          error?: { code?: string | null; message?: string } | null
          incomplete_details?: { reason?: string } | null
          usage?: ResponseUsage | null
        }
        // OpenAI and Open Responses put `code` and `message` on the event itself; some servers
        // nest them in `error`.
        code?: string | null
        message?: string
        error?: { code?: string | null; message?: string }
      }
      switch (e.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          return e.delta ? [{ type: 'text_delta', text: e.delta }] : []
        case 'response.reasoning.delta':
        case 'response.reasoning_text.delta':
        case 'response.reasoning_summary_text.delta':
          return e.delta ? [{ type: 'reasoning_delta', text: e.delta }] : []
        case 'response.output_item.added':
        case 'response.output_item.done':
          if (e.item && e.output_index !== undefined) items.set(e.output_index, e.item)
          return []
        case 'response.completed':
        case 'response.incomplete': {
          finished = true
          const usage = toUsage(e.response?.usage)
          if (e.type === 'response.incomplete') {
            const incomplete = e.response?.incomplete_details?.reason ?? 'unknown'
            return [
              { type: 'done', incomplete, cut: cutReason(incomplete), ...(usage ? { usage } : {}) },
            ]
          }
          return [...parts(e.response?.output), { type: 'done', ...(usage ? { usage } : {}) }]
        }
        case 'response.failed':
          finished = true
          return [
            failed(
              e.response?.error?.code,
              e.response?.error?.message ?? 'The response failed.',
              toUsage(e.response?.usage),
            ),
          ]
        case 'error':
          finished = true
          return [
            failed(e.code ?? e.error?.code, e.message ?? e.error?.message ?? 'Provider error.'),
          ]
        default:
          return []
      }
    },
  }
}

export const responsesApi: ModelApi = {
  name: 'responses',
  path: () => '/responses',
  encode: (request, options) => toResponsesRequest(request, options),
  decoder: createResponsesDecoder,
}

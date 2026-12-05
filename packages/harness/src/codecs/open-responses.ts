// Conversion between a model request and the Open Responses specification, version 2026-04-24
// (https://www.openresponses.org/specification): request to body, stream events to model events.
// The provider keeps no state: each body carries `store: false` and the whole view, never
// `previous_response_id`.

import type { AssistantPart } from '../decide.ts'
import type { Part, PresentedTool, ReasoningLevel } from '../journal.ts'
import type { ModelEvent, ModelRequest } from '../ports.ts'
import { toTranscript, type TranscriptEntry } from './transcript.ts'

type InputContent =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }
  | { type: 'input_file'; file_url: string }

export type InputItem =
  | { type: 'message'; role: 'user' | 'developer'; content: InputContent[] }
  | { type: 'message'; role: 'assistant'; content: { type: 'output_text'; text: string }[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: InputContent[] }
  | {
      type: 'reasoning'
      summary: { type: 'summary_text'; text: string }[]
      encrypted_content?: string
    }

export type FunctionTool = {
  type: 'function'
  name: string
  description: string
  parameters: unknown
  strict: false
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh'

/** Effort sent for each level: the API has no `minimal` nor `max`, so the nearest level stands in. */
export const EFFORTS: Record<ReasoningLevel, ReasoningEffort> = {
  off: 'none',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
}

export type OpenResponsesRequest = {
  model: string
  input: InputItem[]
  instructions?: string
  tools?: FunctionTool[]
  stream: true
  store: false
  include: ['reasoning.encrypted_content']
  reasoning?: { effort?: ReasoningEffort; summary?: 'concise' | 'detailed' | 'auto' }
  max_output_tokens?: number
  temperature?: number
}

export type RequestOptions = {
  model: string
  /** Written into opaque reasoning data, which goes back only to the provider that produced it. */
  provider: string
  reasoning?: OpenResponsesRequest['reasoning']
  maxOutputTokens?: number
  temperature?: number
}

/** Opaque content of a reasoning item, kept as it is in the journal. */
export type ReasoningOpaque = {
  encrypted_content?: string
  summary?: { type: 'summary_text'; text: string }[]
}

/** A tool whose name the specification refuses: letters, digits, `_` and `-`, 64 at most. */
export type ToolNameRefused = { readonly _tag: 'ToolNameRefused'; readonly name: string }

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

const content = (parts: Part[]): InputContent[] =>
  parts.map((p) =>
    p.type === 'text'
      ? { type: 'input_text', text: p.text }
      : p.mediaType.startsWith('image/')
        ? { type: 'input_image', image_url: p.uri }
        : { type: 'input_file', file_url: p.uri },
  )

const functionTool = (tool: PresentedTool): FunctionTool => ({
  type: 'function',
  name: tool.name,
  description: tool.description,
  parameters: tool.inputSchema,
  strict: false,
})

function inputItem(entry: TranscriptEntry, provider: string): InputItem | undefined {
  switch (entry.type) {
    case 'user':
    case 'developer':
      return { type: 'message', role: entry.type, content: content(entry.parts) }
    case 'assistant_text':
      return {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: entry.text }],
      }
    case 'reasoning': {
      const data = (entry.opaque?.provider === provider ? entry.opaque.data : undefined) as
        | ReasoningOpaque
        | undefined
      if (data?.encrypted_content === undefined && (data?.summary?.length ?? 0) === 0) return
      return {
        type: 'reasoning',
        summary: data?.summary ?? [],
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
      return { type: 'function_call_output', call_id: entry.callId, output: content(entry.output) }
  }
}

/** The body of an Open Responses request, or the first tool name the specification refuses. */
export function toOpenResponsesRequest(
  request: ModelRequest,
  options: RequestOptions,
): OpenResponsesRequest | ToolNameRefused {
  const refused = request.tools.find((t) => !TOOL_NAME.test(t.name))
  if (refused) return { _tag: 'ToolNameRefused', name: refused.name }
  const input = toTranscript(request).flatMap((entry) => {
    const item = inputItem(entry, options.provider)
    return item ? [item] : []
  })
  // The level of the request replaces the effort of the options and keeps their summary setting.
  const reasoning = request.reasoning
    ? { ...options.reasoning, effort: EFFORTS[request.reasoning] }
    : options.reasoning
  return {
    model: options.model,
    input,
    ...(request.instructions ? { instructions: request.instructions } : {}),
    ...(request.tools.length > 0 ? { tools: request.tools.map(functionTool) } : {}),
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    ...(reasoning ? { reasoning } : {}),
    ...(options.maxOutputTokens !== undefined
      ? { max_output_tokens: options.maxOutputTokens }
      : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  }
}

/**
 * Tokens of one response, as the provider counts them. `input` excludes the cached tokens, which
 * `cacheRead` and `cacheWrite` count apart.
 */
export type ModelUsage = { input: number; output: number; cacheRead: number; cacheWrite: number }

type ResponseUsage = {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
}

/** Open Responses counts the cached tokens inside `input_tokens`. */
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

/**
 * What one stream event decodes to. A finished response gives its parts as `part` events, then
 * `done`; `incomplete` names why the provider stopped early.
 */
export type OpenResponsesChunk =
  | ModelEvent
  | { type: 'done'; incomplete?: string; usage?: ModelUsage }
  | { type: 'failed'; code: string | null; message: string }

type OutputItem = {
  type?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: { type?: string; text?: string; refusal?: string }[]
  summary?: { type?: string; text?: string }[]
  encrypted_content?: string
}

function parseArguments(raw: string | undefined): unknown {
  if (raw === undefined || raw === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    // Arguments that are not JSON stay as text, and the tool reports the error to the model.
    return raw
  }
}

function toPart(item: OutputItem, provider: string): AssistantPart | undefined {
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
      const opaque: ReasoningOpaque = {
        ...(item.encrypted_content !== undefined
          ? { encrypted_content: item.encrypted_content }
          : {}),
        ...(summary.length > 0 ? { summary } : {}),
      }
      return {
        type: 'reasoning',
        ...(shown !== '' ? { text: shown } : {}),
        ...(Object.keys(opaque).length > 0 ? { opaque: { provider, data: opaque } } : {}),
      }
    }
    case 'function_call':
      return {
        type: 'tool_call',
        callId: item.call_id ?? item.id ?? '',
        tool: item.name ?? '',
        input: parseArguments(item.arguments),
      }
    default:
      // Items specific to a provider, prefixed by its name, are ignored, as the specification asks.
      return undefined
  }
}

/** Decodes the stream events of one response; each event gives zero or more chunks. */
export function createOpenResponsesDecoder(options: { provider: string }) {
  const items = new Map<number, OutputItem>()
  let finished = false

  const parts = (output: OutputItem[] | undefined): OpenResponsesChunk[] => {
    const list = output ?? [...items.entries()].toSorted(([a], [b]) => a - b).map(([, i]) => i)
    return list.flatMap((i) => {
      const part = toPart(i, options.provider)
      return part ? [{ type: 'part' as const, part }] : []
    })
  }

  return {
    get finished() {
      return finished
    },
    push(event: unknown): OpenResponsesChunk[] {
      const e = event as {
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
        error?: { code?: string | null; message?: string }
      }
      switch (e.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          return e.delta ? [{ type: 'text_delta', text: e.delta }] : []
        case 'response.reasoning.delta':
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
          const incomplete =
            e.type === 'response.incomplete'
              ? (e.response?.incomplete_details?.reason ?? 'unknown')
              : undefined
          return [
            ...parts(e.response?.output),
            {
              type: 'done',
              ...(incomplete !== undefined ? { incomplete } : {}),
              ...(usage ? { usage } : {}),
            },
          ]
        }
        case 'response.failed':
          finished = true
          return [
            {
              type: 'failed',
              code: e.response?.error?.code ?? null,
              message: e.response?.error?.message ?? 'The response failed.',
            },
          ]
        case 'error':
          finished = true
          return [
            {
              type: 'failed',
              code: e.error?.code ?? null,
              message: e.error?.message ?? 'Provider error.',
            },
          ]
        default:
          return []
      }
    },
  }
}

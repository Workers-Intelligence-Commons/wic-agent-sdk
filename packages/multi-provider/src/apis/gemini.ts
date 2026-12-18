// The Gemini API's `streamGenerateContent`
// (https://aistudio.google.com/api-reference/generate-content/stream-generate-content, read
// 2026-12-14): request to body, streamed responses to model events. Each streamed `data:` event is
// a whole `GenerateContentResponse`, and the last one carries the finish reason.
//
// Thought signatures may sit on any part. A thought part goes back as it came; the signatures of
// text and call parts go back on the same text or call, counted by position in the response,
// because the harness may drop an empty text or give a call another identifier.

import type {
  AssistantPart,
  ModelRequest,
  ModelUsage,
  Part,
} from '@workers-intelligence-commons/harness'

import { toTranscript, type TranscriptEntry } from '../transcript.ts'
import {
  type Chunk,
  type CutReason,
  dataUri,
  type Decoder,
  type EncodeOptions,
  isObject,
  type ModelApi,
  pieces,
  textOf,
  type ToolNameRefused,
} from './api.ts'

type GeminiPart = Record<string, unknown>
type Content = { role: 'user' | 'model'; parts: GeminiPart[] }

/**
 * Opaque data of a response: a thought part as it came, or the signatures of its non-empty texts
 * and of its calls, by position.
 */
export type GeminiOpaque =
  | { thought: GeminiPart }
  | { signatures: { texts: (string | null)[]; calls: (string | null)[] } }

/** Letters, digits, `_`, `.`, `:` and `-`, 64 at most, not starting with a digit. */
const TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/

function userParts(parts: readonly Part[]): GeminiPart[] {
  return parts.map((p): GeminiPart => {
    if (p.type === 'text') return { text: p.text }
    const data = dataUri(p.uri)
    if (data) return { inlineData: { mimeType: data.mediaType, data: data.data } }
    if (p.uri.startsWith('https://generativelanguage.googleapis.com/')) {
      return { fileData: { mimeType: p.mediaType, fileUri: p.uri } }
    }
    return { text: textOf([p]) }
  })
}

type ModelEntry = Extract<TranscriptEntry, { type: 'assistant_text' | 'reasoning' | 'tool_call' }>

/** One response as the parts of a model turn, with only the thoughts of this model. */
function modelParts(entries: ModelEntry[], opaqueKey: string): GeminiPart[] {
  const out: GeminiPart[] = []
  const texts: GeminiPart[] = []
  const calls: GeminiPart[] = []
  let signatures: Extract<GeminiOpaque, { signatures: unknown }>['signatures'] | undefined
  for (const entry of entries) {
    if (entry.type === 'assistant_text') {
      const part: GeminiPart = { text: entry.text }
      texts.push(part)
      out.push(part)
    } else if (entry.type === 'tool_call') {
      const part: GeminiPart = {
        functionCall: {
          id: entry.callId,
          name: entry.tool,
          args: isObject(entry.input) ? entry.input : {},
        },
      }
      calls.push(part)
      out.push(part)
    } else if (entry.opaque?.provider === opaqueKey) {
      const data = entry.opaque.data as GeminiOpaque
      if ('thought' in data) out.push({ ...data.thought })
      else signatures = data.signatures
    }
  }
  texts.forEach((part, i) => {
    const signature = signatures?.texts[i]
    if (signature) part.thoughtSignature = signature
  })
  calls.forEach((part, i) => {
    const signature = signatures?.calls[i]
    if (signature) part.thoughtSignature = signature
  })
  return out
}

/** The contents of a request; consecutive entries of one role share a turn, which only grows. */
function contents(request: ModelRequest, opaqueKey: string): Content[] {
  const out: Content[] = []
  const add = (role: Content['role'], parts: GeminiPart[]) => {
    if (parts.length === 0) return
    const last = out.at(-1)
    if (last?.role === role) last.parts.push(...parts)
    else out.push({ role, parts })
  }
  let pending: ModelEntry[] = []
  const flush = () => {
    add('model', modelParts(pending, opaqueKey))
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
        flush()
        add('user', userParts(entry.parts))
        break
      case 'tool_result':
        flush()
        add('user', [
          {
            functionResponse: {
              id: entry.callId,
              name: entry.tool,
              response: entry.isError
                ? { error: textOf(entry.output) }
                : { output: textOf(entry.output) },
            },
          },
        ])
        break
    }
  }
  flush()
  return out
}

export function toGeminiRequest(
  request: ModelRequest,
  options: EncodeOptions,
): Record<string, unknown> | ToolNameRefused {
  const refused = request.tools.find((t) => !TOOL_NAME.test(t.name))
  if (refused) return { _tag: 'ToolNameRefused', name: refused.name }
  const level = request.reasoning ?? options.reasoning
  const generationConfig = {
    ...(level && level !== 'off'
      ? { thinkingConfig: { includeThoughts: true, thinkingLevel: level.toUpperCase() } }
      : {}),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  }
  return {
    contents: contents(request, options.opaqueKey),
    ...(request.instructions
      ? { systemInstruction: { parts: [{ text: request.instructions }] } }
      : {}),
    ...(request.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: t.inputSchema,
              })),
            },
          ],
        }
      : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  }
}

type UsageMetadata = {
  promptTokenCount?: number
  cachedContentTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
}

/**
 * `promptTokenCount` holds the cached tokens, and the thoughts are billed as output. Gemini caches
 * implicitly and reports no tokens written to its cache.
 */
const toUsage = (u: UsageMetadata): ModelUsage => {
  const cacheRead = u.cachedContentTokenCount ?? 0
  return {
    input: Math.max(0, (u.promptTokenCount ?? 0) - cacheRead),
    output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    cacheRead,
    cacheWrite: 0,
  }
}

/** Finish reasons that mean the response stopped early, and what they mean. */
export function cutReason(reason: string): CutReason | undefined {
  switch (reason) {
    case 'STOP':
    case 'FINISH_REASON_UNSPECIFIED':
      return undefined
    case 'MAX_TOKENS':
      return 'output_limit'
    case 'SAFETY':
    case 'RECITATION':
    case 'LANGUAGE':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
    case 'IMAGE_PROHIBITED_CONTENT':
    case 'IMAGE_RECITATION':
      return 'content_filter'
    default:
      return 'other'
  }
}

type Streamed = {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[]
  usageMetadata?: UsageMetadata
  promptFeedback?: { blockReason?: string }
  error?: { code?: number; message?: string; status?: string }
}

type Built =
  | { type: 'text'; text: ReturnType<typeof pieces>; signature?: string }
  | { type: 'thought'; text: ReturnType<typeof pieces>; signature?: string }
  | { type: 'call'; id: string; name: string; args: unknown; signature?: string }

export function createGeminiDecoder(options: { opaqueKey: string }): Decoder {
  const built: Built[] = []
  let usage: UsageMetadata | undefined
  let finish: string | undefined
  let finished = false

  const done = (): Chunk[] => {
    finished = true
    const counted = usage ? { usage: toUsage(usage) } : {}
    const cut = finish ? cutReason(finish) : undefined
    if (cut) return [{ type: 'done', incomplete: finish ?? 'unknown', cut, ...counted }]
    const parts: AssistantPart[] = []
    const texts: (string | null)[] = []
    const calls: (string | null)[] = []
    for (const b of built) {
      if (b.type === 'thought') {
        const text = b.text.text
        const thought: GeminiPart = {
          thought: true,
          text,
          ...(b.signature ? { thoughtSignature: b.signature } : {}),
        }
        parts.push({
          type: 'reasoning',
          ...(text !== '' ? { text } : {}),
          opaque: { provider: options.opaqueKey, data: { thought } satisfies GeminiOpaque },
        })
      } else if (b.type === 'text') {
        const text = b.text.text
        parts.push({ type: 'text', text })
        // The journal sends an empty text back as nothing, so it takes no place among the texts.
        if (text !== '') texts.push(b.signature ?? null)
      } else {
        parts.push({ type: 'tool_call', callId: b.id, tool: b.name, input: b.args })
        calls.push(b.signature ?? null)
      }
    }
    if ([...texts, ...calls].some((s) => s !== null)) {
      parts.push({
        type: 'reasoning',
        opaque: {
          provider: options.opaqueKey,
          data: { signatures: { texts, calls } } satisfies GeminiOpaque,
        },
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
      const r = data as Streamed
      if (r.error) {
        finished = true
        const code = r.error.code ?? 0
        return [
          {
            type: 'failed',
            code: r.error.status ?? null,
            message: r.error.message ?? 'Provider error.',
            retryable: code === 429 || code >= 500,
          },
        ]
      }
      if (r.usageMetadata) usage = r.usageMetadata
      if (r.promptFeedback?.blockReason) {
        finished = true
        const counted = usage ? { usage: toUsage(usage) } : {}
        return [
          {
            type: 'done',
            incomplete: r.promptFeedback.blockReason,
            cut: 'content_filter',
            ...counted,
          },
        ]
      }
      const out: Chunk[] = []
      const candidate = r.candidates?.[0]
      for (const p of candidate?.content?.parts ?? []) {
        const signature = typeof p.thoughtSignature === 'string' ? p.thoughtSignature : undefined
        const last = built.at(-1)
        if (isObject(p.functionCall)) {
          const call = p.functionCall
          built.push({
            type: 'call',
            // A call without an identifier gets one from the harness.
            id: typeof call.id === 'string' ? call.id : '',
            name: typeof call.name === 'string' ? call.name : '',
            args: call.args ?? {},
            ...(signature ? { signature } : {}),
          })
          continue
        }
        if (typeof p.text !== 'string') continue
        const kind = p.thought === true ? 'thought' : 'text'
        // A streamed text continues the part before it until a signature closes it.
        let into: Extract<Built, { type: 'text' | 'thought' }> | undefined =
          last && last.type !== 'call' && last.type === kind && !last.signature ? last : undefined
        if (!into) {
          const opened: Extract<Built, { type: 'text' | 'thought' }> =
            kind === 'thought'
              ? { type: 'thought', text: pieces() }
              : { type: 'text', text: pieces() }
          built.push(opened)
          into = opened
        }
        into.text.add(p.text)
        if (signature) into.signature = signature
        if (p.text !== '')
          out.push({ type: kind === 'thought' ? 'reasoning_delta' : 'text_delta', text: p.text })
      }
      if (candidate?.finishReason) finish = candidate.finishReason
      return out
    },
  }
}

export const geminiApi: ModelApi = {
  name: 'gemini',
  path: (model) => `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
  encode: toGeminiRequest,
  decoder: createGeminiDecoder,
}

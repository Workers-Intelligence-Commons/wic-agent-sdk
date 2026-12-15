// What every model API implementation offers, so the networking is written once for all of them.

import type {
  ModelEvent,
  ModelRequest,
  ModelUsage,
  Part,
  ReasoningLevel,
} from '@workers-intelligence-commons/harness'

import type { ApiName, Compat, ModelInfo } from '../types.ts'

/** Why a provider stopped a response early, as the harness names it. */
export type CutReason = 'output_limit' | 'content_filter' | 'other'

/**
 * What one stream event decodes to. Deltas come as they arrive; a finished response gives its
 * parts as `part` events, then `done`. `incomplete` names, in the provider's words, why it
 * stopped early, and `cut` says what that means; a response with `incomplete` gives no part.
 */
export type Chunk =
  | ModelEvent
  | { type: 'done'; incomplete?: string; cut?: CutReason; usage?: ModelUsage }
  | {
      type: 'failed'
      code: string | null
      message: string
      retryable: boolean
      usage?: ModelUsage
    }

export type Decoder = {
  /** Whether the response ended, so nothing after it is read. */
  readonly finished: boolean
  /** One event of the stream, its `data` already parsed as JSON. */
  push(event: { event?: string; data: unknown }): Chunk[]
  /** The end of the stream: an API whose last event is implicit finishes here. */
  end(): Chunk[]
}

/** A tool whose name the API refuses. */
export type ToolNameRefused = { readonly _tag: 'ToolNameRefused'; readonly name: string }

export type EncodeOptions = {
  model: ModelInfo
  /** Written into opaque reasoning data, which goes back only where it came from. */
  opaqueKey: string
  compat: Compat
  /** Level when the request carries none. */
  reasoning?: ReasoningLevel
  maxOutputTokens?: number
  temperature?: number
}

export type ModelApi = {
  name: ApiName
  /** Path of a streamed model call, from the API's base address. */
  path: (model: string) => string
  encode: (
    request: ModelRequest,
    options: EncodeOptions,
  ) => Record<string, unknown> | ToolNameRefused
  decoder: (options: { opaqueKey: string; compat: Compat }) => Decoder
}

/** The effort name an API takes for a level; `off` is `none`. */
export const effortOf = (level: ReasoningLevel) => (level === 'off' ? 'none' : level)

/**
 * Arguments of a tool call, parsed once its text is complete. Text that is not JSON stays as
 * text, and the tool's validation reports the error to the model.
 */
export function parseArguments(raw: string | undefined): unknown {
  if (raw === undefined || raw === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The text of parts, with a file the API cannot take named by its address. */
export const textOf = (parts: readonly Part[]): string =>
  parts.map((p) => (p.type === 'text' ? p.text : fileMention(p))).join('\n')

export const fileMention = (p: Extract<Part, { type: 'file' }>) => `[File ${p.mediaType}: ${p.uri}]`

const DATA_URI = /^data:([^;,]+);base64,(.*)$/s

/** The media type and base64 data of a `data:` address, if it is one. */
export function dataUri(uri: string): { mediaType: string; data: string } | undefined {
  const match = DATA_URI.exec(uri)
  return match ? { mediaType: match[1] ?? '', data: match[2] ?? '' } : undefined
}

/**
 * Collects the pieces of a streamed text without joining them at every delta, so a long tool
 * argument costs one join at its end.
 */
export function pieces() {
  const list: string[] = []
  return {
    add(piece: string | undefined) {
      if (piece) list.push(piece)
    },
    get text() {
      return list.join('')
    },
    get empty() {
      return list.length === 0
    },
  }
}

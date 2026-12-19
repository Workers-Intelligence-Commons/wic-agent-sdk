// What a provider is, as data: where it answers, which API each of its models speaks, where its
// credential goes, and the ways of reaching it that its terms open.

import type { ReasoningLevel } from '@workers-intelligence-commons/harness'

/** The model APIs this package speaks, each written once. */
export type ApiName = 'chat-completions' | 'responses' | 'anthropic-messages' | 'gemini'

/** A page that was read, and the day it was read, in `YYYY-MM-DD`. */
export type Source = { url: string; read: string }

/** The page of a provider's terms that allows a way, with the sentence that allows it. */
export type Terms = Source & { quote: string }

/** USD per million tokens. */
export type Prices = { input: number; output: number; cacheRead: number; cacheWrite: number }

/**
 * Where a credential goes in a request: as a bearer token, in a header of its own (with a prefix
 * before the secret, none by default), in a query parameter, or nowhere, for a server that asks
 * for none.
 */
export type CredentialPlacement =
  | { type: 'bearer' }
  | { type: 'header'; name: string; prefix?: string }
  | { type: 'query'; name: string }
  | { type: 'none' }

/**
 * Differences a provider or a model has from the API it speaks. Each API reads only its own
 * fields.
 */
export type Compat = {
  /** Chat Completions: the field of a streamed delta and of a message that holds reasoning text. */
  reasoningField?: 'reasoning_content' | 'reasoning'
  /** Chat Completions: how the reasoning level is sent; `reasoning_effort` by default. */
  effortParam?: 'reasoning_effort' | 'reasoning' | 'none'
  /** Chat Completions: the role of the instructions; `system` by default. */
  systemRole?: 'system' | 'developer'
  /**
   * Chat Completions: the provider caches only up to blocks marked as Anthropic does, so the
   * instructions and the last block of each request carry `cache_control`.
   */
  cacheControl?: boolean
  /** Responses: the reasoning summary to ask for; none by default. */
  reasoningSummary?: 'auto' | 'concise' | 'detailed'
  /**
   * Responses: the provider gives its reasoning in plain text and takes it back as it came, and its
   * schema takes a past answer as plain text and an image with its `detail`.
   */
  plainItems?: boolean
  /** Anthropic Messages: the model takes no `thinking` nor `output_config` field. */
  noThinking?: boolean
}

export type ModelInfo = {
  id: string
  name?: string
  api: ApiName
  /** Tokens the model accepts in one request; unknown for a model a listing did not size. */
  contextSize?: number
  /** Output tokens to ask for where the API requires a number; 32000 by default. */
  maxOutput?: number
  /** The levels the model accepts, `off` among them when it can answer without reasoning. */
  reasoningLevels: readonly ReasoningLevel[]
  prices?: Prices
  compat?: Compat
}

/** The context of one call, which the application gives; `conversationId` is always there. */
export type CallContext = { readonly conversationId: string; readonly [key: string]: string }

/** What a hook adds to a request, or why it refuses to send it. */
export type HookResult =
  | { headers?: Record<string, string>; body?: Record<string, unknown> }
  | { refused: string }

/**
 * What a provider needs beyond data, run before each model call: it reads the call's context and
 * the request body, and returns headers to add and the body to send instead.
 */
export type Hook = (call: {
  context: CallContext
  body: Record<string, unknown>
  model: ModelInfo
}) => HookResult

/** The kinds of application a provider's terms name for a way open only to them. */
export type ConditionId = 'open-source-where-its-user-is' | 'coding-agent'

/** A condition the application declares it meets, in the provider's words. */
export type Condition = { id: ConditionId; text: string }

/** One way of reaching a provider, such as an API key or a sign-in whose token the app gives. */
export type Way = {
  id: string
  name: string
  credential: CredentialPlacement
  /** The page of the terms that opens this way; an application's own provider may have none. */
  terms?: Terms
  /** A way open only to a kind of application: off until the application declares it meets it. */
  condition?: Condition
  headers?: Record<string, string>
  hook?: Hook
  /** Retries before the stream starts, when the application sets none; 3 by default. */
  retries?: number
}

/** Where a provider lists the models a credential reaches, and how to read that list. */
export type ModelList = { url: string; read: (body: unknown, provider: Provider) => ModelInfo[] }

export type Provider = {
  id: string
  name: string
  /** The base address of each API the provider speaks, without a trailing slash. */
  endpoints: Partial<Record<ApiName, string>>
  /** Headers every request carries, such as an API version. */
  headers?: Record<string, string>
  ways: readonly Way[]
  /** The models this description knows, with their prices; a listing can find more. */
  models: readonly ModelInfo[]
  /** The page the prices of `models` were copied from. */
  pricing?: Source
  modelList?: ModelList
  /** One light call, a `GET` of this address, that a valid credential passes. */
  check?: string
}

/** A credential as the application gives it: a key or token, with the headers the provider asks. */
export type Credential = { secret: string; headers?: Record<string, string> }

/** Returns the credential of a provider's way at the moment of a call. */
export type CredentialSource = (way: {
  provider: string
  way: string
}) => Credential | string | Promise<Credential | string>

// The journal of a conversation: an append-only list of items, the only state the harness keeps.

export type Trust = 'owner' | 'known' | 'untrusted'

export type Part =
  | { type: 'text'; text: string }
  | { type: 'file'; uri: string; mediaType: string; sha256: string }

/** Free data that belongs to the application: the harness never reads or writes it. */
export type Meta = Record<string, unknown>

/**
 * How much the model reasons before it answers, chosen with each message from the person. Each
 * adapter maps it to what its provider accepts; `off` asks for no reasoning.
 */
export type ReasoningLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const REASONING_LEVELS: readonly ReasoningLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/** `direct`: the assistant's free text is shown to the person. `private`: only `say` reaches them. */
export type FreeText = 'direct' | 'private'

/** `fixed`: the tool list never changes. `open`: tools are reached through search and call. */
export type ToolMode = 'fixed' | 'open'

/**
 * An awaited call gets its result before the model goes on. A background call gets a receipt at
 * once, and its outcome arrives later as an input.
 */
export type CallMode = 'awaited' | 'background'

export type JSONSchema = Record<string, unknown> | boolean

/** A tool as the model sees it. */
export type PresentedTool = {
  name: string
  description: string
  inputSchema: JSONSchema
  modes: readonly CallMode[]
}

export type PermissionAnswer =
  | { answer: 'allow'; decidedBy?: string }
  | { answer: 'deny'; reason: string; decidedBy?: string }
  | { answer: 'pending' }

export type ItemBody =
  /** First item of every journal: the choices made when the conversation was created. */
  | {
      kind: 'opened'
      conversationId: string
      freeText: FreeText
      toolMode: ToolMode
      tools: PresentedTool[]
    }
  | { kind: 'message'; parts: Part[]; reasoning?: ReasoningLevel }
  | { kind: 'context'; role: 'system' | 'user'; trust: Trust; parts: Part[] }
  | { kind: 'agent_message'; agent: string; trust: Trust; parts: Part[] }
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text?: string; opaque?: { provider: string; data: unknown } }
  | { kind: 'tool_call'; callId: string; tool: string; input: unknown; mode: CallMode }
  | ({ kind: 'permission'; callId: string } & PermissionAnswer)
  /** The call was handed to where it runs, and its outcome arrives later as an input. */
  | { kind: 'tool_running'; callId: string }
  /**
   * What the provider receives for a call: the result of an awaited call, or the receipt of a
   * background one.
   */
  | { kind: 'tool_result'; callId: string; output: Part[]; isError?: boolean; receipt?: true }
  /** The outcome of a background call, after its receipt. */
  | { kind: 'tool_outcome'; callId: string; output: Part[]; isError?: boolean }
  | { kind: 'interrupted' }
  /** A resume that lifted a spent model-call budget or a failed model call. */
  | { kind: 'resumed' }
  | { kind: 'model_failed'; error: string }
  /** Replaces the items from `from` to `to` with `summary` in what the model sees. */
  | { kind: 'compacted'; from: string; to: string; summary: string }

/** `at` is the time of the input that produced the item. */
export type Item = { id: string; at: string; meta?: Meta } & ItemBody

export type ItemOf<K extends Item['kind']> = Extract<Item, { kind: K }>

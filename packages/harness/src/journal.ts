// The journal of a conversation: an append-only list of items, the only state the harness keeps.

export type Trust = 'owner' | 'known' | 'untrusted'

export type Part =
  | { type: 'text'; text: string }
  | { type: 'file'; uri: string; mediaType: string; sha256: string }

/** Free data that belongs to the application: the harness never reads or writes it. */
export type Meta = Record<string, unknown>

/**
 * Tokens of one model response, as the provider counts them. `input` excludes the cached tokens,
 * which `cacheRead` and `cacheWrite` count apart.
 */
export type ModelUsage = { input: number; output: number; cacheRead: number; cacheWrite: number }

/**
 * A model failure as the journal keeps it, so that a replay tells a rate limit from a bad request:
 * the fields of the `ModelFailed` or `ModelCutShort` the model port reported, without the message,
 * or only the tag of an adapter that crashed.
 */
export type ModelFailureRecord =
  | { _tag: 'ModelFailed'; retryable: boolean; status?: number; code?: string }
  | { _tag: 'ModelCutShort'; reason: 'output_limit' | 'content_filter' | 'other' }
  | { _tag: 'AdapterCrashed' }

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

/**
 * `fixed`: the tool list never changes. `open`: tools are reached through search and call.
 * `script`: tools are functions that a script calls.
 */
export type ToolMode = 'fixed' | 'open' | 'script'

/**
 * An awaited call gets its result before the model goes on. A background call gets a receipt at
 * once, and its outcome arrives later as an input.
 */
export type CallMode = 'awaited' | 'background'

export type JSONSchema = Record<string, unknown> | boolean

/** Vocabulary of MCP tool annotations, read by the permissions port. */
export type ToolAnnotations = {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** A tool as the application declares it. */
export type ToolSpec = {
  name: string
  description: string
  inputSchema: JSONSchema
  /** The ways the tool can be called; when both are listed, the model chooses at each call. */
  modes: readonly [CallMode, ...CallMode[]]
  annotations?: ToolAnnotations
  /** Free data set by the application, such as where the tool comes from. */
  meta?: Meta
  /**
   * How long a background call of this tool may run, in milliseconds, before it fails. Without
   * it, a running background call has no deadline. The harness's `waitMs` limit does not apply to
   * it.
   */
  backgroundLimitMs?: number
}

/** A tool as the model sees it. */
export type PresentedTool = {
  name: string
  description: string
  inputSchema: JSONSchema
  modes: readonly CallMode[]
}

/**
 * `decidedBy` names where a decision came from, such as a rule or the person. A pending answer is
 * not a decision yet; it may still name what made it pending.
 */
export type PermissionAnswer =
  | { answer: 'allow'; decidedBy: string }
  | { answer: 'deny'; reason: string; decidedBy: string }
  | { answer: 'pending'; decidedBy?: string }

export type ItemBody =
  /** First item of every journal: the choices made when the conversation was created. */
  | {
      kind: 'opened'
      conversationId: string
      freeText: FreeText
      toolMode: ToolMode
      /** Sent at the start of every request, so they never change once the conversation opens. */
      instructions: string
      tools: PresentedTool[]
      /**
       * In the fixed mode, the application's tools as declared when the conversation opened: their
       * annotations and metadata go to the permissions port for the whole conversation. Empty in
       * the open and script modes, where tools are listed again at each call.
       */
      specs: ToolSpec[]
    }
  | { kind: 'message'; parts: Part[]; reasoning?: ReasoningLevel }
  /** With `defer`, the context waits for the next model call instead of starting a turn. */
  | { kind: 'context'; role: 'system' | 'user'; trust: Trust; parts: Part[]; defer?: true }
  | { kind: 'agent_message'; agent: string; trust: Trust; parts: Part[] }
  /**
   * The items of a model response. The last one of a response carries its `usage`, when the model
   * reported it. A response stopped through `send`'s `stop` signal keeps the text and reasoning
   * that had streamed, no tool call, and its last item carries `stopped`.
   */
  | { kind: 'text'; text: string; usage?: ModelUsage; stopped?: true }
  | {
      kind: 'reasoning'
      text?: string
      opaque?: { provider: string; data: unknown }
      usage?: ModelUsage
      stopped?: true
    }
  | {
      kind: 'tool_call'
      callId: string
      tool: string
      input: unknown
      mode: CallMode
      usage?: ModelUsage
    }
  /**
   * A function that a script called: a tool call in full, which the model does not see. `within` is
   * the call of the script. The items that follow a tool call follow it too, under its `callId`,
   * and its `tool_result` is what the script receives.
   */
  | { kind: 'function_call'; callId: string; within: string; tool: string; input: unknown }
  /**
   * The engine is about to run the script, from its start or from where it waited. The run ends with
   * `script_paused` or with the result of the script. When neither follows, the run was cut short, and
   * the script is not run again, since what stopped it could stop it each time.
   */
  | { kind: 'script_started'; callId: string }
  /**
   * The script received every result written before this item, and waits for others. `image` is the
   * SHA-256, in hexadecimal, of the image its engine gave of it.
   */
  | { kind: 'script_paused'; callId: string; image?: string }
  /**
   * `mode` replaces the one of the `tool_call` item, when the tool could not be listed as that item
   * was written and runs another way.
   */
  | ({ kind: 'permission'; callId: string; mode?: CallMode } & PermissionAnswer)
  /**
   * The call was handed to where it runs, and its outcome arrives later as an input. `deadline` is
   * when a running background call fails, from its tool's `backgroundLimitMs`.
   */
  | { kind: 'tool_running'; callId: string; deadline?: string }
  /**
   * The tool needs an answer before it can finish, as when an MCP server asks the person a
   * question. `question` is the tool's own data, which the application brings to whoever answers;
   * `state` is kept for the tool alone. The call waits for a `tool_answer` input, like a pending
   * permission waits for its decision.
   */
  | { kind: 'tool_question'; callId: string; question: unknown; state?: unknown }
  /** The answer to the call's last question. The call runs again with it. */
  | { kind: 'tool_answer'; callId: string; answer: unknown }
  /**
   * What the provider receives for a call: the result of an awaited call, or the receipt of a
   * background one. `trust` is that of whoever produced the result, when the input named it.
   * `display` is what the tool gave for the application to show, such as the data of an MCP Apps
   * page: it stays beside `output` and never reaches the model.
   */
  | {
      kind: 'tool_result'
      callId: string
      output: Part[]
      isError?: boolean
      receipt?: true
      trust?: Trust
      display?: unknown
    }
  /**
   * The outcome of a background call, after its receipt. `trust` is that of whoever produced the
   * outcome, when the input named it. `display` is as on `tool_result`.
   */
  | {
      kind: 'tool_outcome'
      callId: string
      output: Part[]
      isError?: boolean
      trust?: Trust
      display?: unknown
    }
  | { kind: 'interrupted' }
  /** A resume that lifted a spent model-call budget or a failed model call. */
  | { kind: 'resumed' }
  /**
   * `error` describes the failure for a reader. `failure` is what the model port reported, absent
   * when the harness itself refused the response, as an empty summary. `usage` counts the tokens
   * the failed call spent, when the model reported them.
   */
  | { kind: 'model_failed'; error: string; failure?: ModelFailureRecord; usage?: ModelUsage }
  /**
   * Replaces the items from `from` to `to` with `summary` in what the model sees. `usage` counts
   * the tokens of the call that wrote the summary.
   */
  | { kind: 'compacted'; from: string; to: string; summary: string; usage?: ModelUsage }

/** `at` is the time of the input that produced the item. */
export type Item = { id: string; at: string; meta?: Meta } & ItemBody

export type ItemOf<K extends Item['kind']> = Extract<Item, { kind: K }>

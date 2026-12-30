// The ports through which the harness reaches the world. Each one is an Effect service; an
// application provides its adapters when it creates the harness.

import { Context, type Effect, type Stream } from 'effect'

import type { AssistantPart } from './decide.ts'
import type {
  JournalFailure,
  ModelFailure,
  PermissionsFailure,
  ScriptsFailure,
  ToolFailure,
} from './failures.ts'
import type {
  CallMode,
  Item,
  Meta,
  ModelUsage,
  Part,
  PermissionAnswer,
  PresentedTool,
  ReasoningLevel,
  Trust,
} from './journal.ts'
import type { ScriptJob, ScriptStep } from './script-job.ts'
import type { ToolAnnotations, ToolSpec } from './tools.ts'
import type { ViewEntry } from './view.ts'

export type ModelRequest = {
  conversationId: string
  instructions: string
  /** The same list for the whole conversation, so the provider's prompt cache holds. */
  tools: readonly PresentedTool[]
  view: readonly ViewEntry[]
  /**
   * The conversation reaches its tools through `search_tools` and `call_tool`. An adapter whose
   * provider loads tools on demand natively may translate those two tools into that mechanism.
   */
  toolSearch: boolean
  /** One of the levels the model states, or none when the person chose none. */
  reasoning?: ReasoningLevel
}

/**
 * What a model streams. Deltas reach the application as they come; the response is made of the
 * `part` events alone, so an adapter sends each part whole once it is complete. Every adapter
 * sends `usage` once per response, before its stream ends or fails, when the provider counted the
 * tokens; the harness writes it into the journal with the response.
 */
export type ModelEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'part'; part: AssistantPart }
  | { type: 'usage'; usage: ModelUsage }

export type ModelPort = {
  /** Tokens the model accepts in one request; the harness compacts before a request exceeds it. */
  readonly contextSize: number
  /** Levels the model accepts; a level chosen by the person maps to the closest one. */
  readonly reasoningLevels: readonly ReasoningLevel[]
  /**
   * Streams one response. A response the provider cut short, at the output token limit or by a
   * content filter, fails with `ModelCutShort` and sends none of its parts, so that a truncated
   * call never reaches the harness.
   */
  readonly stream: (request: ModelRequest) => Stream.Stream<ModelEvent, ModelFailure>
}

export type ToolRequest = {
  conversationId: string
  callId: string
  tool: string
  input: unknown
  mode: CallMode
  /** Time of the input being handled. */
  at: string
  /** When the call runs again after a question it asked was answered: that question and answer. */
  answered?: ToolAnswered
}

/** A question a call asked, the state its tool kept with it, and the answer that came. */
export type ToolAnswered = { question: unknown; state?: unknown; answer: unknown }

/**
 * `done`: `output` goes to the model; `display` is what the tool gives for the application to show,
 * which the harness keeps beside the output and never sends to the model. `running`: the outcome
 * arrives later, as an input to `send`. `question`: the tool needs an answer before it can finish;
 * the harness writes the question, the call waits for a `tool_answer` input, and then runs again
 * with `answered`. `display`, `question` and `state` must be JSON, because the journal keeps them.
 */
export type ToolRun =
  | { type: 'done'; output: Part[]; isError?: boolean; display?: unknown }
  | { type: 'running' }
  | { type: 'question'; question: unknown; state?: unknown }

/**
 * A listing that leaves out the tools of the sources that could not be listed, each named by its
 * failure, which the harness reports as a port failure.
 */
export type PartialToolList = { tools: readonly ToolSpec[]; failures: readonly ToolFailure[] }

/** The tools of a listing, whole or partial. */
export const listedTools = (listing: readonly ToolSpec[] | PartialToolList): readonly ToolSpec[] =>
  'tools' in listing ? listing.tools : listing

export type ToolsPort = {
  /**
   * The tools the conversation can reach. With a fixed tool list, the list read when the
   * conversation opens is the one presented for its whole life, so a partial listing at that
   * moment fails the opening, and the next `send` lists again. In the open mode, a partial listing
   * leaves out the missing tools of that listing only.
   */
  readonly list: (
    conversationId: string,
  ) => Effect.Effect<readonly ToolSpec[] | PartialToolList, ToolFailure>
  /**
   * Runs a call, at least once. A call that asked a question runs again, under the same `callId`,
   * once the answer arrives. The harness records the outcome only after `run` returns, so when
   * that record cannot be written, for example on a journal conflict or a Worker stopped mid-call,
   * a later `send` runs the call again under the same `callId`. The `callId` is the idempotency
   * key: a tool whose effect must not happen twice recognizes a `callId` it already ran and returns
   * what it returned then.
   */
  readonly run: (request: ToolRequest) => Effect.Effect<ToolRun, ToolFailure>
}

export type PermissionRequest = {
  conversationId: string
  callId: string
  /** For a call through `call_tool`, the tool it names and the input it passes. */
  tool: string
  input: unknown
  mode: CallMode
  annotations: ToolAnnotations
  meta: Meta
  /** Trust of what triggered the turn: a message from the person counts as `owner`. */
  trust: Trust
  at: string
}

export type PermissionsPort = {
  readonly check: (
    request: PermissionRequest,
  ) => Effect.Effect<PermissionAnswer, PermissionsFailure>
}

export type JournalPort = {
  /** The items of a conversation, oldest first; an unknown conversation has none. */
  readonly read: (conversationId: string) => Effect.Effect<readonly Item[], JournalFailure>
  /**
   * Appends `items` only if `expectedLast` is still the identifier of the last item (`null` for an
   * empty conversation); otherwise fails with `JournalConflict` and writes nothing.
   */
  readonly append: (
    conversationId: string,
    expectedLast: string | null,
    items: readonly Item[],
  ) => Effect.Effect<void, JournalFailure>
  /**
   * Replaces an item's `meta`, or removes it when `meta` is undefined, and changes nothing else.
   * Metadata belongs to the application: the harness never calls this, and the item stays the last
   * one or not as it was. Fails with `JournalFailed` when the conversation holds no such item.
   */
  readonly setMeta: (
    conversationId: string,
    itemId: string,
    meta: Meta | undefined,
  ) => Effect.Effect<void, JournalFailure>
}

/**
 * The inner boundary between the harness and the engine of the script mode. It runs a script as far
 * as it goes with the answers it has. The engine keeps nothing between two runs. A script is done
 * only once each of its calls has its answer.
 */
export type ScriptEnginePort = {
  readonly run: (job: ScriptJob) => Effect.Effect<ScriptStep, ScriptsFailure>
}

export type ScriptImageRef = { conversationId: string; callId: string }

/**
 * Where an application keeps the images of waiting scripts, at most one for each call. The harness
 * checks an image against the journal before it uses it, and does without one that is missing.
 */
export type ScriptImagesPort = {
  readonly save: (ref: ScriptImageRef, image: Uint8Array) => Effect.Effect<void, ScriptsFailure>
  readonly load: (ref: ScriptImageRef) => Effect.Effect<Uint8Array | undefined, ScriptsFailure>
  readonly remove: (ref: ScriptImageRef) => Effect.Effect<void, ScriptsFailure>
}

/** What the entry points under `./script` give, and `createHarness` takes, for the script mode. */
export type ScriptMode = { readonly engine: ScriptEnginePort; readonly images?: ScriptImagesPort }

export class Model extends Context.Service<Model, ModelPort>()('wic/harness/Model') {}
export class Tools extends Context.Service<Tools, ToolsPort>()('wic/harness/Tools') {}
/** Only an application that uses the script mode provides it. */
export class Scripts extends Context.Service<Scripts, ScriptMode>()('wic/harness/Scripts') {}
export class Permissions extends Context.Service<Permissions, PermissionsPort>()(
  'wic/harness/Permissions',
) {}
export class Journal extends Context.Service<Journal, JournalPort>()('wic/harness/Journal') {}

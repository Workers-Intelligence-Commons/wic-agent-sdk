// The port through which lineage reaches the application, which stores the tree, runs the
// conversations and keeps the budget counter.

import { Data, Effect } from 'effect'

import type { CallMode, Input, ToolRun } from '@workers-intelligence-commons/harness'

/** The application could not do what lineage asked, for example because a conversation is unknown. */
export class LineageFailed extends Data.TaggedError('LineageFailed')<{ message: string }> {}

/** A promise-based adapter threw something that is not a `LineageFailed`; `cause` keeps it. */
export class LineageCrashed extends Data.TaggedError('LineageCrashed')<{ cause: unknown }> {}

export type LineageFailure = LineageFailed | LineageCrashed

export type CreateRequest = {
  /** The identifier lineage chose for the child, from its parent and the call that created it. */
  id: string
  parent: string
  /** The name the parent gave the child. */
  name: string
  at: string
}

/**
 * A question or a task one conversation gave another, still waiting for its answer. `callId` is the
 * asker's `ask` or `create_child` call, which the answer settles.
 */
export type Question = { asker: string; callId: string; addressee: string; mode: CallMode }

export type LineagePort = {
  /**
   * Creates a conversation as a child of `parent`: from then on, `parentOf(id)` is `parent` and
   * `childrenOf(parent)` lists `id`. The child's first input arrives afterwards through `deliver`.
   */
  readonly create: (request: CreateRequest) => Effect.Effect<void, LineageFailure>
  /** The conversation's parent, or `null` for the root of a tree or a conversation outside any. */
  readonly parentOf: (conversationId: string) => Effect.Effect<string | null, LineageFailure>
  readonly childrenOf: (conversationId: string) => Effect.Effect<readonly string[], LineageFailure>
  /**
   * Hands an input to a conversation. It is called while the sender's own call to `send` runs, so
   * the application queues the target's `send` rather than awaiting it inside this call.
   */
  readonly deliver: (conversationId: string, input: Input) => Effect.Effect<void, LineageFailure>
  /**
   * Marks the conversation stopped, which is the application's own state, and ends what it was
   * doing. Lineage calls it once for each conversation of a stopped subtree.
   */
  readonly stop: (conversationId: string, at: string) => Effect.Effect<void, LineageFailure>
  /** Messages between agents the tree may still send; `tree` is the identifier of its root. */
  readonly budgetLeft: (tree: string) => Effect.Effect<number, LineageFailure>
  /**
   * Takes one message from the tree's budget for the charge named `key`, atomically, so that a call
   * is charged exactly once: under a key already charged, it returns `true` and changes nothing.
   * It returns `false` when no message was left, and then nothing changes and the key stays
   * uncharged. Lineage gives each call its own key, made of the caller and the call identifier.
   */
  readonly spend: (tree: string, key: string) => Effect.Effect<boolean, LineageFailure>
  /** Keeps a question until it is closed. */
  readonly openQuestion: (question: Question) => Effect.Effect<void, LineageFailure>
  /**
   * Removes the asker's question with this call identifier and returns it, atomically, so that it
   * is answered once: `null` when no such question is open.
   */
  readonly closeQuestion: (
    asker: string,
    callId: string,
  ) => Effect.Effect<Question | null, LineageFailure>
  /** The open questions the conversation asked or was asked. */
  readonly questionsOf: (
    conversationId: string,
  ) => Effect.Effect<readonly Question[], LineageFailure>
  /**
   * What a lineage call of the conversation returned, kept by `keepResult`, or `null`. The harness
   * runs a call again when it could not record its outcome, and lineage then returns this instead
   * of acting twice.
   */
  readonly resultOf: (
    conversationId: string,
    callId: string,
  ) => Effect.Effect<ToolRun | null, LineageFailure>
  readonly keepResult: (
    conversationId: string,
    callId: string,
    result: ToolRun,
  ) => Effect.Effect<void, LineageFailure>
}

type Promised<T> = T extends (...args: infer A) => Effect.Effect<infer R, LineageFailure>
  ? (...args: A) => Promise<R> | R
  : never

/** The lineage port as plain functions that return a value or a promise. */
export type PromiseLineage = { [K in keyof LineagePort]: Promised<LineagePort[K]> }

function toFailure(error: unknown): LineageFailure {
  if (error instanceof LineageFailed || error instanceof LineageCrashed) return error
  if (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'LineageFailed' &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return new LineageFailed({ message: error.message })
  }
  return new LineageCrashed({ cause: error })
}

function wrap<A extends unknown[], R>(
  f: (...args: A) => Promise<R> | R,
): (...args: A) => Effect.Effect<R, LineageFailure> {
  return (...args) => Effect.tryPromise({ try: async () => f(...args), catch: toFailure })
}

/**
 * Wraps a promise-based adapter. A rejection with a `LineageFailed`, as an instance or a plain
 * object with that `_tag` and a `message`, stays one; any other rejection becomes `LineageCrashed`.
 */
export function lineageFromPromise(adapter: PromiseLineage): LineagePort {
  return {
    create: wrap(adapter.create),
    parentOf: wrap(adapter.parentOf),
    childrenOf: wrap(adapter.childrenOf),
    deliver: wrap(adapter.deliver),
    stop: wrap(adapter.stop),
    budgetLeft: wrap(adapter.budgetLeft),
    spend: wrap(adapter.spend),
    openQuestion: wrap(adapter.openQuestion),
    closeQuestion: wrap(adapter.closeQuestion),
    questionsOf: wrap(adapter.questionsOf),
    resultOf: wrap(adapter.resultOf),
    keepResult: wrap(adapter.keepResult),
  }
}

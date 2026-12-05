// `createHarness`, and the promise side of the harness: the same work as the Effect entry point,
// with failures returned as tagged values instead of thrown.

import { Cause, Context, Effect, Stream } from 'effect'

import { combineTools } from './combine.ts'
import type { Input } from './decide.ts'
import { type HarnessConfig, type HarnessEvent, replayConversation, send } from './engine.ts'
import {
  AdapterCrashed,
  JournalConflict,
  JournalFailed,
  type JournalFailure,
  ModelFailed,
  PermissionsFailed,
  type PortName,
  type SendFailure,
  ToolFailed,
} from './failures.ts'
import type { Item, Meta, PermissionAnswer } from './journal.ts'
import {
  Journal,
  type JournalPort,
  Model,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
  Permissions,
  type PermissionRequest,
  type PermissionsPort,
  type ToolRequest,
  type ToolRun,
  Tools,
  type ToolsPort,
} from './ports.ts'
import type { State } from './state.ts'
import type { ToolSpec } from './tools.ts'

export type HarnessOptions = HarnessConfig & {
  model: ModelPort
  tools: ToolsPort
  /**
   * Skills, for example from `skillsKit` of the `./skills` entry point: their list follows the
   * instructions, and their tool joins the application's tools.
   */
  skills?: { instructions: string; tools: ToolsPort }
  permissions: PermissionsPort
  journal: JournalPort
}

/** The last event of a call to `send` on the promise side, when it failed. */
export type SendFailed = { type: 'failed'; failure: SendFailure }

export type Harness = {
  /**
   * The events of one input, ending with `final` or `failed`; it never throws. The work waits for
   * the loop at each event, so leaving the loop early stops it there: at most the items behind the
   * event not yet read are written, and nothing after them.
   */
  send: (conversationId: string, input: Input) => AsyncIterable<HarnessEvent | SendFailed>
  /** The state rebuilt from the journal, or the journal's failure. */
  replay: (conversationId: string) => Promise<State | JournalFailure>
  /** The same work as an Effect stream and an Effect, with every port already provided. */
  effect: {
    send: (conversationId: string, input: Input) => Stream.Stream<HarnessEvent, SendFailure>
    replay: (conversationId: string) => Effect.Effect<State, JournalFailure>
  }
}

/** A defect is a bug, in an adapter or in the harness; the promise side still returns it as a value. */
function failureOf<E>(cause: Cause.Cause<E>): E | AdapterCrashed {
  const found = Cause.findError(cause)
  return found._tag === 'Success'
    ? found.success
    : new AdapterCrashed({ port: 'harness', cause: Cause.squash(cause) })
}

export function createHarness(options: HarnessOptions): Harness {
  const { model, tools, skills, permissions, journal, ...base } = options
  const instructions = [base.instructions, skills?.instructions].filter(Boolean).join('\n\n')
  const config: HarnessConfig = { ...base, ...(instructions ? { instructions } : {}) }
  const context = Context.make(Model, model).pipe(
    Context.add(Tools, skills ? combineTools(tools, skills.tools) : tools),
    Context.add(Permissions, permissions),
    Context.add(Journal, journal),
  )
  // Both entry points report a defect, in an adapter or in the harness, as `AdapterCrashed`.
  const effectSend = (conversationId: string, input: Input) =>
    send(config, conversationId, input).pipe(
      Stream.provideContext(context),
      Stream.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Stream.failCause(cause) : Stream.fail(failureOf(cause)),
      ),
    )
  const effectReplay = (conversationId: string) =>
    replayConversation(conversationId).pipe(Effect.provideContext(context))
  return {
    send: (conversationId, input) =>
      Stream.toAsyncIterable(
        effectSend(conversationId, input).pipe(
          Stream.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Stream.empty
              : Stream.succeed<HarnessEvent | SendFailed>({
                  type: 'failed',
                  failure: failureOf(cause),
                }),
          ),
        ),
      ),
    replay: (conversationId) =>
      Effect.runPromise(
        effectReplay(conversationId).pipe(
          Effect.catchCause((cause) => Effect.succeed(failureOf(cause))),
        ),
      ),
    effect: { send: effectSend, replay: effectReplay },
  }
}

type Failure = { readonly _tag: string }
type FailureClass<F extends Failure> = new (fields: never) => F

/**
 * Wraps a promise-based adapter function as an Effect. A rejection with a failure of the port's own
 * set (an instance, or a plain object with its `_tag`) stays that failure; anything else becomes
 * `AdapterCrashed`, which keeps what was thrown as its cause. The signal aborts when the work is
 * interrupted.
 */
export function fromPromise<Args extends unknown[], A, F extends Failure>(
  port: PortName,
  known: Readonly<Record<string, FailureClass<F>>>,
  f: (signal: AbortSignal, ...args: Args) => Promise<A> | A,
): (...args: Args) => Effect.Effect<A, F | AdapterCrashed> {
  return (...args) =>
    Effect.tryPromise({
      try: async (signal) => f(signal, ...args),
      catch: (error) => toFailure(port, known, error),
    })
}

function toFailure<F extends Failure>(
  port: PortName,
  known: Readonly<Record<string, FailureClass<F>>>,
  error: unknown,
): F | AdapterCrashed {
  if (typeof error === 'object' && error !== null && '_tag' in error) {
    const Class = typeof error._tag === 'string' ? known[error._tag] : undefined
    if (Class) return error instanceof Class ? error : new Class(error as never)
  }
  return new AdapterCrashed({ port, cause: error })
}

export type PromiseModel = {
  contextSize: number
  reasoningLevels: ModelPort['reasoningLevels']
  /** Rejecting with a `ModelFailed` reports a known failure; any other throw is a crash. */
  stream: (request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>
}

export function modelFromPromise(adapter: PromiseModel): ModelPort {
  return {
    contextSize: adapter.contextSize,
    reasoningLevels: adapter.reasoningLevels,
    stream: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const controller = new AbortController()
          yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
          const events = yield* Effect.try({
            try: () => adapter.stream(request, controller.signal),
            catch: (error) => toFailure('model', { ModelFailed }, error),
          })
          return Stream.fromAsyncIterable(events, (error) =>
            toFailure('model', { ModelFailed }, error),
          )
        }),
      ),
  }
}

export type PromiseTools = {
  list: (conversationId: string) => Promise<readonly ToolSpec[]> | readonly ToolSpec[]
  run: (request: ToolRequest, signal: AbortSignal) => Promise<ToolRun>
}

export function toolsFromPromise(adapter: PromiseTools): ToolsPort {
  return {
    list: fromPromise('tools', { ToolFailed }, (_signal, conversationId: string) =>
      adapter.list(conversationId),
    ),
    run: fromPromise('tools', { ToolFailed }, (signal, request: ToolRequest) =>
      adapter.run(request, signal),
    ),
  }
}

export type PromisePermissions = {
  check: (request: PermissionRequest) => Promise<PermissionAnswer> | PermissionAnswer
}

export function permissionsFromPromise(adapter: PromisePermissions): PermissionsPort {
  return {
    check: fromPromise(
      'permissions',
      { PermissionsFailed },
      (_signal, request: PermissionRequest) => adapter.check(request),
    ),
  }
}

export type PromiseJournal = {
  read: (conversationId: string) => Promise<readonly Item[]>
  /** Rejects with a `JournalConflict` when `expectedLast` is no longer the last item. */
  append: (
    conversationId: string,
    expectedLast: string | null,
    items: readonly Item[],
  ) => Promise<void>
  setMeta: (conversationId: string, itemId: string, meta: Meta | undefined) => Promise<void>
}

export function journalFromPromise(adapter: PromiseJournal): JournalPort {
  const known: Record<string, FailureClass<JournalConflict | JournalFailed>> = {
    JournalConflict,
    JournalFailed,
  }
  return {
    read: fromPromise('journal', known, (_signal, conversationId: string) =>
      adapter.read(conversationId),
    ),
    append: fromPromise(
      'journal',
      known,
      (_signal, conversationId: string, expectedLast: string | null, items: readonly Item[]) =>
        adapter.append(conversationId, expectedLast, items),
    ),
    setMeta: fromPromise(
      'journal',
      known,
      (_signal, conversationId: string, itemId: string, meta: Meta | undefined) =>
        adapter.setMeta(conversationId, itemId, meta),
    ),
  }
}

// `createHarness`, and the promise side of the harness: the same work as the Effect entry point,
// with failures returned as tagged values instead of thrown.

import { Cause, Context, Effect, Stream } from 'effect'

import { combineTools } from './combine.ts'
import type { Input } from './decide.ts'
import {
  type HarnessConfig,
  type HarnessEvent,
  replayConversation,
  send,
  type SendOptions,
} from './engine.ts'
import {
  AdapterCrashed,
  JournalConflict,
  JournalFailed,
  type JournalFailure,
  ModelCutShort,
  ModelFailed,
  PermissionsFailed,
  type PortName,
  ScriptsFailed,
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
  type ScriptImageRef,
  type ScriptImagesPort,
  type ScriptMode,
  Scripts,
  type ToolRequest,
  type ToolRun,
  Tools,
  type ToolsPort,
} from './ports.ts'
import type { State } from './state.ts'
import type { ToolSpec } from './tools.ts'

/**
 * Each port takes an Effect adapter or a promise-based one, which the harness wraps itself: a
 * method may return an Effect (a `Stream` for the model), or a value, a promise or an async
 * iterable.
 */
export type HarnessOptions = HarnessConfig & {
  model: ModelAdapter
  tools: ToolsAdapter
  /**
   * Skills, for example from `skillsKit` of the `./skills` entry point: their list follows the
   * instructions, and their tool joins the application's tools.
   */
  skills?: { instructions: string; tools: ToolsPort }
  permissions: PermissionsAdapter
  journal: JournalAdapter
  /**
   * What the script mode needs, from the entry point under `./script` that fits where the
   * application runs. Without it, no conversation can open in the script mode.
   */
  script?: ScriptMode
}

/** The last event of a call to `send` on the promise side, when it failed. */
export type SendFailed = { type: 'failed'; failure: SendFailure }

export type Harness = {
  /**
   * The events of one input, ending with `final` or `failed`; it never throws. The work waits for
   * the loop at each event, so leaving the loop early stops it there: at most the items behind the
   * event not yet read are written, and nothing after them. To stop and keep what the model had
   * streamed, abort `options.stop` and read on until the end.
   */
  send: (
    conversationId: string,
    input: Input,
    options?: SendOptions,
  ) => AsyncIterable<HarnessEvent | SendFailed>
  /** The state rebuilt from the journal, or the journal's failure. */
  replay: (conversationId: string) => Promise<State | JournalFailure>
  /** The same work as an Effect stream and an Effect, with every port already provided. */
  effect: {
    send: (
      conversationId: string,
      input: Input,
      options?: SendOptions,
    ) => Stream.Stream<HarnessEvent, SendFailure>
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
  const { model, tools, skills, permissions, journal, script, ...base } = options
  const instructions = [base.instructions, skills?.instructions].filter(Boolean).join('\n\n')
  const config: HarnessConfig = { ...base, ...(instructions ? { instructions } : {}) }
  const ownTools = toolsFromPromise(tools)
  const ports = Context.make(Model, modelFromPromise(model)).pipe(
    Context.add(Tools, skills ? combineTools(ownTools, skills.tools) : ownTools),
    Context.add(Permissions, permissionsFromPromise(permissions)),
    Context.add(Journal, journalFromPromise(journal)),
  )
  const context = script ? Context.add(ports, Scripts, script) : ports
  // Both entry points report a defect, in an adapter or in the harness, as `AdapterCrashed`.
  const effectSend = (conversationId: string, input: Input, sendOptions?: SendOptions) =>
    send(config, conversationId, input, sendOptions).pipe(
      Stream.provideContext(context),
      Stream.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Stream.failCause(cause) : Stream.fail(failureOf(cause)),
      ),
    )
  const effectReplay = (conversationId: string) =>
    replayConversation(conversationId).pipe(Effect.provideContext(context))
  return {
    send: (conversationId, input, sendOptions) =>
      Stream.toAsyncIterable(
        effectSend(conversationId, input, sendOptions).pipe(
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

/** Like `fromPromise`, except that an Effect returned by `f` is used as it is. */
function fromEither<Args extends unknown[], A, F extends Failure>(
  port: PortName,
  known: Readonly<Record<string, FailureClass<F>>>,
  f: (signal: AbortSignal, ...args: Args) => Effect.Effect<A, F> | Promise<A> | A,
): (...args: Args) => Effect.Effect<A, F | AdapterCrashed> {
  return (...args) =>
    Effect.suspend(() => {
      const controller = new AbortController()
      let result: Effect.Effect<A, F> | Promise<A> | A
      try {
        result = f(controller.signal, ...args)
      } catch (error) {
        return Effect.fail(toFailure(port, known, error))
      }
      if (Effect.isEffect(result)) return result as Effect.Effect<A, F>
      return Effect.tryPromise({
        try: async () => result as Promise<A> | A,
        catch: (error) => toFailure(port, known, error),
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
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
  /**
   * Rejecting with a `ModelFailed` or a `ModelCutShort` reports a known failure; any other throw
   * is a crash.
   */
  stream: (request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>
}

/**
 * A port as either kind of adapter: each method returns an Effect (a `Stream` for the model), or a
 * value, a promise or an async iterable. The signal aborts when the work is interrupted.
 */
type Either<P, E> = {
  [K in keyof P]: P[K] extends (...args: infer A) => infer R
    ? (
        ...args: A
      ) => R | (K extends keyof E ? (E[K] extends (...a: never[]) => infer S ? S : never) : never)
    : P[K]
}

export type ModelAdapter = Either<PromiseModel, ModelPort>
export type ToolsAdapter = Either<PromiseTools, ToolsPort>
export type PermissionsAdapter = Either<PromisePermissions, PermissionsPort>
export type JournalAdapter = Either<PromiseJournal, JournalPort>

const MODEL_FAILURES: Record<string, FailureClass<ModelFailed | ModelCutShort>> = {
  ModelFailed,
  ModelCutShort,
}

/** Wraps a promise-based model adapter; an Effect one is returned as it is. */
export function modelFromPromise(adapter: ModelAdapter): ModelPort {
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
            catch: (error) => toFailure('model', MODEL_FAILURES, error),
          })
          if (Stream.isStream(events)) return events as ReturnType<ModelPort['stream']>
          return Stream.fromAsyncIterable(events as AsyncIterable<ModelEvent>, (error) =>
            toFailure('model', MODEL_FAILURES, error),
          )
        }),
      ),
  }
}

export type PromiseTools = {
  list: (conversationId: string) => Promise<readonly ToolSpec[]> | readonly ToolSpec[]
  run: (request: ToolRequest, signal: AbortSignal) => Promise<ToolRun>
}

/** Wraps a promise-based tools adapter; the methods of an Effect one keep their Effects. */
export function toolsFromPromise(adapter: ToolsAdapter): ToolsPort {
  return {
    list: fromEither('tools', { ToolFailed }, (_signal, conversationId: string) =>
      adapter.list(conversationId),
    ),
    run: fromEither('tools', { ToolFailed }, (signal, request: ToolRequest) =>
      adapter.run(request, signal),
    ),
  }
}

export type PromisePermissions = {
  check: (request: PermissionRequest) => Promise<PermissionAnswer> | PermissionAnswer
}

/** Wraps a promise-based permissions adapter; the method of an Effect one keeps its Effect. */
export function permissionsFromPromise(adapter: PermissionsAdapter): PermissionsPort {
  return {
    check: fromEither('permissions', { PermissionsFailed }, (_signal, request: PermissionRequest) =>
      adapter.check(request),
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

/** Wraps a promise-based journal adapter; the methods of an Effect one keep their Effects. */
export function journalFromPromise(adapter: JournalAdapter): JournalPort {
  const known: Record<string, FailureClass<JournalConflict | JournalFailed>> = {
    JournalConflict,
    JournalFailed,
  }
  return {
    read: fromEither('journal', known, (_signal, conversationId: string) =>
      adapter.read(conversationId),
    ),
    append: fromEither(
      'journal',
      known,
      (_signal, conversationId: string, expectedLast: string | null, items: readonly Item[]) =>
        adapter.append(conversationId, expectedLast, items),
    ),
    setMeta: fromEither(
      'journal',
      known,
      (_signal, conversationId: string, itemId: string, meta: Meta | undefined) =>
        adapter.setMeta(conversationId, itemId, meta),
    ),
  }
}

export type PromiseScriptImages = {
  save: (ref: ScriptImageRef, image: Uint8Array) => Promise<void>
  load: (ref: ScriptImageRef) => Promise<Uint8Array | undefined>
  remove: (ref: ScriptImageRef) => Promise<void>
}
export type ScriptImagesAdapter = Either<PromiseScriptImages, ScriptImagesPort>

/** Wraps a promise-based place for images; the methods of an Effect one keep their Effects. */
export function scriptImagesFromPromise(adapter: ScriptImagesAdapter): ScriptImagesPort {
  const known = { ScriptsFailed }
  return {
    save: fromEither('scripts', known, (_signal, ref: ScriptImageRef, image: Uint8Array) =>
      adapter.save(ref, image),
    ),
    load: fromEither('scripts', known, (_signal, ref: ScriptImageRef) => adapter.load(ref)),
    remove: fromEither('scripts', known, (_signal, ref: ScriptImageRef) => adapter.remove(ref)),
  }
}

// `send` around the decision logic: it rebuilds the state from the journal, does each step the
// decision logic asks for through the ports, writes what it leads to, and ends with a final state.
// Nothing outlives the call.

import { Effect, Option, Queue, Stream } from 'effect'

import {
  accept,
  type AssistantPart,
  opensConversation,
  type FinalState,
  functionErrors,
  type Input,
  interruption,
  type Limits,
  next,
  outputText,
  reachedInputErrors,
  record,
  scriptLimits,
} from './decide.ts'
import {
  describeFailure,
  failureRecord,
  InvalidInput,
  type ModelFailure,
  ScriptsFailed,
  type ScriptsFailure,
  type SendFailure,
  type ToolFailure,
  UnknownCall,
} from './failures.ts'
import { closestReasoning, compactionThreshold } from './fit.ts'
import { deterministicUuid } from './ids.ts'
import type { FreeText, Item, ModelFailureRecord, ModelUsage, Part, ToolMode } from './journal.ts'
import {
  Journal,
  listedTools,
  Model,
  type ModelRequest,
  Permissions,
  type ScriptMode,
  Scripts,
  type ToolRun,
  Tools,
} from './ports.ts'
import type { ScriptStep } from './script-job.ts'
import {
  type CallState,
  extend,
  findCall,
  isOpen,
  LIST_FUNCTIONS,
  replay,
  scriptResults,
  type State,
} from './state.ts'
import {
  callMode,
  CALL_TOOL,
  functionList,
  reachedTool,
  scriptFunctions,
  SEARCH_TOOL,
  searchResult,
  type ToolSpec,
  withoutBackground,
} from './tools.ts'
import { SUMMARY_PROMPT, type ViewEntry } from './view.ts'

/**
 * What the application sets once, for every conversation the harness serves. The instructions and
 * the two modes are written into a conversation's journal when it opens, and kept from then on.
 */
export type HarnessConfig = {
  instructions?: string
  limits?: Limits
  /** Default `direct`; the input that opens a conversation may choose otherwise. */
  freeText?: FreeText
  /** Default `fixed`; the input that opens a conversation may choose otherwise. */
  toolMode?: ToolMode
}

export type HarnessEvent =
  /** An item, once the journal has accepted it. */
  | { type: 'item'; item: Item }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  /**
   * A model or tool failure, or one of the script mode. It is also written into the journal where
   * the model sees it, except when the image of a script could not be kept or found, which only
   * makes the script run again from its start.
   */
  | { type: 'port_failure'; failure: ModelFailure | ToolFailure | ScriptsFailure; callId?: string }
  /** Always the last event of a call to `send` that did not fail. */
  | { type: 'final'; final: FinalState }

/** What a call to `send` takes besides its input. */
export type SendOptions = {
  /**
   * Stops the call. The work in progress ends: a response that was streaming is written as far as
   * it streamed, without its calls, and its last item carries `stopped`. Then the calls that wait
   * fail as on an `interrupt` input, and the call ends with its final state.
   */
  stop?: AbortSignal
}

type Services = Model | Tools | Permissions | Journal

/** What `stoppable` gives instead of the work's result when the stop signal aborted first. */
const STOPPED: unique symbol = Symbol('stopped')

/** The work, or `STOPPED` when `signal` aborts first, which interrupts the work. */
const stoppable = <A, E, R>(signal: AbortSignal | undefined, work: Effect.Effect<A, E, R>) =>
  signal === undefined ? work : Effect.raceFirst(work, Effect.as(abortOf(signal), STOPPED))

/** Succeeds once `signal` aborts. */
const abortOf = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const done = () => resume(Effect.void)
    signal.addEventListener('abort', done, { once: true })
    return Effect.sync(() => signal.removeEventListener('abort', done))
  })

const textParts = (t: string): Part[] => [{ type: 'text', text: t }]

/** Bytes of an image beyond which it is not kept: the script then runs again from its start. */
const MAX_KEPT_IMAGE = 8 * 1024 * 1024

/** Whether a script waited with an image, even if its last wait had none. */
const hadImage = (state: State, callId: string) =>
  state.items.some((i) => i.kind === 'script_paused' && i.callId === callId && i.image)

const hexSha256 = (bytes: Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()))
    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
  })

/** Characters that open every request of a conversation: its instructions and its tool list. */
const prefixOf = (opened: State['opened']) =>
  (opened?.instructions ?? '').length + JSON.stringify(opened?.tools ?? []).length

/**
 * Handles one input of a conversation. Every event goes through `emit`, the final state last;
 * a failure ends the call without a final state, and the journal keeps what was written before it.
 */
export const run = (
  config: HarnessConfig,
  conversationId: string,
  input: Input,
  emit: (event: HarnessEvent) => Effect.Effect<void>,
  options: SendOptions = {},
): Effect.Effect<FinalState, SendFailure, Services> =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const model = yield* Model
    const tools = yield* Tools
    const permissions = yield* Permissions
    const scripts = Option.getOrUndefined(yield* Effect.serviceOption(Scripts))

    let state = replay(yield* journal.read(conversationId))
    /** Set once the stop signal was handled: from then on the call only writes and finishes. */
    let stopping = false

    /**
     * The limits for the conversation as it stands. With no limit set, one result keeps at most
     * half of what the view may hold, so that a single large result cannot leave a turn too big to
     * send.
     */
    const limitsOf = (opened: State['opened']): Limits => {
      const set = config.limits ?? {}
      const compactAbove = compactionThreshold(
        model.contextSize,
        prefixOf(opened),
        set.compactAbove,
      )
      return {
        ...set,
        compactAbove,
        resultChars: set.resultChars ?? Math.max(1, Math.floor(compactAbove / 2)),
      }
    }
    /** Characters of view the model's context holds, whatever compaction threshold is set. */
    const roomOf = (opened: State['opened']) =>
      compactionThreshold(model.contextSize, prefixOf(opened), undefined)

    /** The tools listed for the conversation; the sources a partial listing left out are reported. */
    const listTools = () =>
      Effect.gen(function* () {
        const listing = yield* tools.list(conversationId)
        if ('failures' in listing) {
          for (const failure of listing.failures) yield* emit({ type: 'port_failure', failure })
        }
        return listedTools(listing)
      })

    const at = input.at

    const write = (items: readonly Item[]) =>
      Effect.gen(function* () {
        if (items.length === 0) return
        yield* journal.append(conversationId, state.lastId, items)
        const before = state
        state = extend(state, items)
        for (const item of items) {
          yield* emit({ type: 'item', item })
          const isEnd = item.kind === 'tool_result' || item.kind === 'tool_outcome'
          if (isEnd && hadImage(before, item.callId)) {
            yield* withImages(item.callId, (images, ref) => images.remove(ref))
          }
        }
      })

    /** The images of the scripts that ran during this call to `send`. */
    const taken = new Map<string, { sha256: string; bytes: Uint8Array }>()

    /** Does something with the place of the images, if there is one; a failure is only reported. */
    const withImages = <A>(
      callId: string,
      work: (
        images: NonNullable<ScriptMode['images']>,
        ref: { conversationId: string; callId: string },
      ) => Effect.Effect<A, ScriptsFailure>,
    ): Effect.Effect<A | undefined> =>
      scripts?.images === undefined
        ? Effect.succeed(undefined)
        : work(scripts.images, { conversationId, callId }).pipe(
            Effect.catch((failure) =>
              emit({ type: 'port_failure', failure, callId }).pipe(Effect.as(undefined)),
            ),
          )

    /** Keeps the images of the scripts that wait, for the call to `send` that will go on. */
    const keepImages = Effect.gen(function* () {
      for (const [callId, { sha256, bytes }] of taken) {
        const call = findCall(state, callId)
        if (!call || !isOpen(call) || call.script?.image?.sha256 !== sha256) continue
        if (bytes.length > MAX_KEPT_IMAGE) continue
        yield* withImages(callId, (images, ref) => images.save(ref, bytes))
      }
    })

    /** The image the journal names for a script, or undefined when nobody holds that very one. */
    const imageOf = (call: CallState) =>
      Effect.gen(function* () {
        const named = call.script?.image
        if (!named) return undefined
        const { sha256, received } = named
        const recent = taken.get(call.callId)
        if (recent?.sha256 === sha256) return { bytes: recent.bytes, received }
        const kept = yield* withImages(call.callId, (images, ref) => images.load(ref))
        if (kept === undefined) return undefined
        // The engine reads a copy, so the bytes it gets are the very ones that were checked.
        const bytes = kept.slice()
        return (yield* hexSha256(bytes)) === sha256 ? { bytes, received } : undefined
      })

    /** Runs a script as far as it goes with the results its calls have. */
    const runScript = (mode: ScriptMode, call: CallState, limits: Limits) =>
      Effect.gen(function* () {
        const { script } = call.input as { script: string }
        const made = state.items.find((i) => i.id === call.itemId)
        const image = yield* imageOf(call)
        return yield* mode.engine.run({
          script,
          startedAt: Date.parse(made?.at ?? at),
          seed: deterministicUuid(['wic/script-seed/1', conversationId, call.callId]),
          calls: state.calls
            .filter((c) => c.within === call.callId)
            .map((c) => ({ name: c.tool, input: c.input })),
          answers: scriptResults(state, call.callId).map(({ index, item }) => ({
            call: index,
            at: Date.parse(item.at),
            ok: item.isError !== true,
            value: outputText(item.output),
          })),
          ...(image ? { image } : {}),
          limits: scriptLimits(limits),
        })
      })

    /**
     * The fixed tool list a conversation opens with. It is kept for the conversation's whole life,
     * so a source that cannot be listed fails the opening, and the next `send` lists again.
     */
    const fixedTools = Effect.gen(function* () {
      const listing = yield* tools.list(conversationId)
      if ('failures' in listing && listing.failures[0]) {
        return yield* Effect.fail(listing.failures[0])
      }
      return listedTools(listing)
    })

    const openingMode = input.opening?.toolMode ?? config.toolMode ?? 'fixed'
    if (!state.opened && openingMode === 'script' && !scripts && opensConversation(input)) {
      return yield* Effect.fail(
        new InvalidInput({ message: 'The script mode needs the `script` option of the harness.' }),
      )
    }
    const accepted = accept(
      state,
      input,
      {
        conversationId,
        freeText: input.opening?.freeText ?? config.freeText ?? 'direct',
        toolMode: openingMode,
        instructions: config.instructions ?? '',
        // The other modes list their tools again at each call, so they need none when they open.
        tools:
          !state.opened && openingMode === 'fixed' && opensConversation(input)
            ? yield* fixedTools
            : [],
      },
      limitsOf(state.opened),
    )
    if ('failure' in accepted) {
      const failure = accepted.failure
      return yield* Effect.fail(
        failure._tag === 'UnknownCall'
          ? new UnknownCall({ callId: failure.callId })
          : new InvalidInput({ message: failure.message }),
      )
    }
    yield* write(accepted.items)
    // Such an input is no reason to end a script that may still compute for another call to `send`.
    const isIdle = accepted.items.length === 0 && input.type !== 'resume'

    /**
     * Streams one response, passing its deltas on when `deltas`; a failure is reported, then
     * returned as text. The usage the model reported comes with either, even after a failure. When
     * the stop signal aborts, `stopped` holds the whole parts received, then the text and reasoning
     * passed on since the last of them.
     */
    function callModel(request: ModelRequest, deltas: boolean) {
      const parts: AssistantPart[] = []
      let streamed: ({ type: 'text'; text: string } | { type: 'reasoning'; text: string })[] = []
      let usage: ModelUsage | undefined
      const answered = model.stream(request).pipe(
        Stream.runForEach((event) => {
          switch (event.type) {
            case 'part':
              return Effect.sync(() => {
                parts.push(event.part)
                streamed = []
              })
            case 'usage':
              return Effect.sync(() => void (usage = event.usage))
            default:
              if (!deltas) return Effect.void
              // A delta counts once it is passed on, so the stopped response holds what was shown.
              return emit(event).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    const type = event.type === 'text_delta' ? 'text' : 'reasoning'
                    const last = streamed.at(-1)
                    if (last?.type === type) last.text += event.text
                    else streamed.push({ type, text: event.text })
                  }),
                ),
              )
          }
        }),
        Effect.as<
          | { parts: AssistantPart[] }
          | { failure: string; record?: ModelFailureRecord }
          | { stopped: AssistantPart[] }
        >({ parts }),
        Effect.catch((failure: ModelFailure) =>
          emit({ type: 'port_failure', failure }).pipe(
            Effect.as({ failure: describeFailure(failure), record: failureRecord(failure) }),
          ),
        ),
      )
      return stoppable(options.stop, answered).pipe(
        Effect.map((answer) => ({
          ...(answer === STOPPED ? { stopped: [...parts, ...streamed] } : answer),
          usage,
        })),
      )
    }

    /**
     * Writes what had streamed of a stopped response, then fails the calls that wait, as an
     * `interrupt` input does.
     */
    const stopHere = (parts: AssistantPart[]) =>
      Effect.gen(function* () {
        stopping = true
        yield* write(record(state, { type: 'model_stopped', parts, at }))
        yield* write(interruption(state, at))
      })

    /**
     * The tool a call reaches, its declaration and the input it receives. In the fixed mode the
     * declaration is the one written when the conversation opened; in the other modes the tools are
     * listed again, since they can be added at any time. The call of a script takes the way its
     * tool has, awaited when it has both, and the script waits for its outcome either way.
     */
    const resolve = (call: CallState, toolMode: ToolMode, opened: State['opened']) =>
      Effect.gen(function* () {
        const reached = reachedTool(call, toolMode)
        const specs: readonly ToolSpec[] =
          toolMode === 'fixed' ? (opened?.specs ?? []) : yield* listTools()
        const spec = specs.find((t) => t.name === reached.tool)
        const passed = spec ? withoutBackground(reached.input, spec.modes) : reached.input
        const mode = (() => {
          if (!spec) return call.mode
          if (call.within !== undefined) {
            return spec.modes.includes('awaited') ? call.mode : 'background'
          }
          // Its tool may not have been listed when the call was written; it is settled here once.
          return toolMode === 'open' &&
            call.tool === CALL_TOOL.name &&
            call.permission === 'unchecked'
            ? callMode(spec.modes, [call.input, reached.input])
            : call.mode
        })()
        return { tool: reached.tool, input: passed, mode, spec, specs }
      })

    while (true) {
      if (!stopping && options.stop?.aborted) {
        yield* stopHere([])
        continue
      }
      const opened = state.opened
      const instructions = opened?.instructions ?? ''
      const toolMode = opened?.toolMode ?? 'fixed'
      const limits = limitsOf(opened)
      const step = next(state, at, limits, roomOf(opened), isIdle)
      const before = state.lastId
      // An interruption leaves no call to check or run and no answer to ask for.
      if (stopping && step.type !== 'write' && step.type !== 'finish') {
        return yield* Effect.die(new Error(`the ${step.type} step came after a stop`))
      }
      switch (step.type) {
        case 'finish':
          yield* keepImages
          yield* emit({ type: 'final', final: step.final })
          return step.final
        case 'write':
          yield* write(step.items)
          break
        case 'check_permission': {
          const answer = yield* stoppable(
            options.stop,
            Effect.gen(function* () {
              const target = yield* resolve(step.call, toolMode, opened)
              // The tools may not have been listed when the model answered.
              const rejected =
                step.call.within === undefined
                  ? reachedInputErrors(step.call, toolMode, target.specs)
                  : functionErrors(state, step.call, target.spec)
              if (rejected !== undefined) return { rejected }
              const { mode } = target
              const answered = yield* permissions.check({
                conversationId,
                callId: step.call.callId,
                tool: target.tool,
                input: target.input,
                mode: target.mode,
                annotations: target.spec?.annotations ?? {},
                meta: target.spec?.meta ?? {},
                trust: state.trust,
                at,
              })
              return { answer: answered, mode }
            }).pipe(
              // A script can go on without a tool that cannot be found now.
              Effect.catchTag('ToolFailed', (failure) =>
                step.call.within === undefined
                  ? Effect.fail(failure)
                  : emit({ type: 'port_failure', failure, callId: step.call.callId }).pipe(
                      Effect.as({ rejected: `The tool failed: ${describeFailure(failure)}` }),
                    ),
              ),
            ),
          )
          if (answer === STOPPED) {
            yield* stopHere([])
            continue
          }
          const { callId } = step.call
          if ('rejected' in answer) {
            const error = answer.rejected
            yield* write(record(state, { type: 'call_rejected', callId, error, at }, limits))
            break
          }
          yield* write(record(state, { type: 'permission', callId, ...answer, at }, limits))
          break
        }
        case 'run_tool': {
          const call = step.call
          let limitMs: number | undefined
          const outcome = yield* stoppable<ToolRun | ToolFailure, never, Services>(
            options.stop,
            Effect.gen(function* () {
              const target = yield* resolve(call, toolMode, opened)
              if (target.mode === 'background') limitMs = target.spec?.backgroundLimitMs
              if (toolMode === 'open' && call.tool === SEARCH_TOOL.name) {
                const query = (call.input as { query?: unknown } | null)?.query
                return {
                  type: 'done',
                  output: textParts(searchResult(target.specs, query)),
                } as const
              }
              if (
                toolMode === 'script' &&
                call.within === undefined &&
                call.tool === LIST_FUNCTIONS
              ) {
                const functions = scriptFunctions(target.specs, opened?.freeText ?? 'direct')
                const room = limits.resultChars ?? Number.POSITIVE_INFINITY
                return {
                  type: 'done',
                  output: textParts(functionList(functions, call.input, room)),
                } as const
              }
              if (toolMode !== 'fixed' && !target.spec) {
                return {
                  type: 'done',
                  output: textParts(`There is no tool named ${target.tool}.`),
                  isError: true,
                } as const
              }
              return yield* tools.run({
                conversationId,
                callId: call.callId,
                tool: target.tool,
                input: target.input,
                mode: target.mode,
                at,
                ...(call.answered ? { answered: call.answered } : {}),
              })
            }).pipe(Effect.catch((failure) => Effect.succeed(failure))),
          )
          if (outcome === STOPPED) {
            yield* stopHere([])
            continue
          }
          if ('_tag' in outcome) {
            yield* emit({ type: 'port_failure', failure: outcome, callId: call.callId })
            const output = textParts(`The tool failed: ${describeFailure(outcome)}`)
            yield* write(
              record(
                state,
                { type: 'tool_done', callId: call.callId, output, isError: true, at },
                limits,
              ),
            )
          } else if (outcome.type === 'question') {
            yield* write(
              record(
                state,
                {
                  type: 'tool_question',
                  callId: call.callId,
                  question: outcome.question,
                  ...(outcome.state !== undefined ? { state: outcome.state } : {}),
                  at,
                },
                limits,
              ),
            )
          } else if (outcome.type === 'running') {
            yield* write(
              record(
                state,
                {
                  type: 'tool_running',
                  callId: call.callId,
                  ...(limitMs !== undefined ? { limitMs } : {}),
                  at,
                },
                limits,
              ),
            )
          } else {
            yield* write(
              record(
                state,
                {
                  type: 'tool_done',
                  callId: call.callId,
                  output: outcome.output,
                  ...(outcome.isError ? { isError: true } : {}),
                  ...(outcome.display !== undefined ? { display: outcome.display } : {}),
                  at,
                },
                limits,
              ),
            )
          }
          break
        }
        case 'run_script': {
          const call = step.call
          const { callId } = call
          // Written first, so that a run that ends this program is seen to have begun.
          yield* write(record(state, { type: 'script_started', callId, at }, limits))
          const ran = yield* stoppable<ScriptStep | ScriptsFailure, never, Services>(
            options.stop,
            (scripts
              ? runScript(scripts, call, limits)
              : Effect.fail(new ScriptsFailed({ message: 'this harness runs no script' }))
            ).pipe(Effect.catch((failure) => Effect.succeed(failure))),
          )
          if (ran === STOPPED) {
            yield* stopHere([])
            continue
          }
          if ('_tag' in ran) {
            yield* emit({ type: 'port_failure', failure: ran, callId })
            const message = `The script could not run: ${describeFailure(ran)}.`
            yield* write(record(state, { type: 'script_failed', callId, message, at }, limits))
          } else if (ran.type === 'failed') {
            const { message } = ran
            yield* write(record(state, { type: 'script_failed', callId, message, at }, limits))
          } else if (ran.type === 'done') {
            const { value } = ran
            yield* write(record(state, { type: 'script_done', callId, value, at }, limits))
          } else {
            let image: string | undefined
            if (ran.image !== undefined) {
              image = yield* hexSha256(ran.image)
              taken.set(callId, { sha256: image, bytes: ran.image })
            }
            const { calls } = ran
            yield* write(
              record(state, { type: 'script_waiting', callId, calls, image, at }, limits),
            )
          }
          break
        }
        case 'summarize': {
          const summaryRequest: ViewEntry = {
            kind: 'context',
            id: deterministicUuid(['wic/summary-request/1', step.from, step.to]),
            at,
            role: 'user',
            trust: 'owner',
            parts: textParts(SUMMARY_PROMPT),
          }
          // The summary is the harness's own: its text never reaches the application as speech.
          const answer = yield* callModel(
            {
              conversationId,
              instructions,
              tools: opened?.tools ?? [],
              toolSearch: toolMode === 'open',
              view: [...step.view, summaryRequest],
            },
            false,
          )
          if ('stopped' in answer) {
            yield* stopHere([])
            continue
          }
          const summary =
            'failure' in answer
              ? ''
              : answer.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('')
          // An empty summary would replace the whole range with nothing in every later request.
          const failure =
            'failure' in answer
              ? answer.failure
              : summary.trim() === ''
                ? 'the summary of the past came back without text'
                : undefined
          const usage = answer.usage
          yield* write(
            record(
              state,
              failure !== undefined
                ? {
                    type: 'model_failed',
                    error: failure,
                    failure: 'record' in answer ? answer.record : undefined,
                    usage,
                    at,
                  }
                : { type: 'summary', from: step.from, to: step.to, summary, usage, at },
            ),
          )
          break
        }
        case 'call_model': {
          const reasoning = closestReasoning(step.reasoning, model.reasoningLevels)
          const answer = yield* callModel(
            {
              conversationId,
              instructions,
              tools: step.tools,
              toolSearch: toolMode === 'open',
              view: step.view,
              ...(reasoning ? { reasoning } : {}),
            },
            true,
          )
          if ('stopped' in answer) {
            yield* stopHere(answer.stopped)
            continue
          }
          if ('failure' in answer) {
            yield* write(
              record(state, {
                type: 'model_failed',
                error: answer.failure,
                failure: answer.record,
                usage: answer.usage,
                at,
              }),
            )
            break
          }
          const asksCallTool = answer.parts.some(
            (p) => p.type === 'tool_call' && p.tool === CALL_TOOL.name,
          )
          // The response is paid for and must be written: when the tools cannot be listed, the
          // tools its calls reach are checked before their permission is asked instead.
          const specs =
            toolMode === 'open' && asksCallTool
              ? yield* listTools().pipe(
                  Effect.catch((failure) =>
                    emit({ type: 'port_failure', failure }).pipe(Effect.as(undefined)),
                  ),
                )
              : undefined
          yield* write(
            record(
              state,
              { type: 'model_response', parts: answer.parts, specs, usage: answer.usage, at },
              limits,
            ),
          )
          break
        }
      }
      // Every step but `finish` writes; one that writes nothing would be asked for again forever.
      if (state.lastId === before) {
        return yield* Effect.die(new Error(`the ${step.type} step wrote nothing`))
      }
    }
  })

/** The Effect entry point: the events of one call to `send`, the final state last. */
export const send = (
  config: HarnessConfig,
  conversationId: string,
  input: Input,
  options: SendOptions = {},
): Stream.Stream<HarnessEvent, SendFailure, Services> =>
  Stream.callback<HarnessEvent, SendFailure, Services>(
    (queue) =>
      run(
        config,
        conversationId,
        input,
        (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
        options,
      ).pipe(
        Effect.matchEffect({
          onSuccess: () => Queue.end(queue),
          onFailure: (failure) => Queue.fail(queue, failure),
        }),
      ),
    // The work waits for the consumer at each event, so leaving the stream stops it there.
    { bufferSize: 1, strategy: 'suspend' },
  )

/** The state of a conversation, rebuilt from its journal without calling the model or a tool. */
export const replayConversation = (conversationId: string) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    return replay(yield* journal.read(conversationId))
  })

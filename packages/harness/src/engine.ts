// `send` around the decision logic: it rebuilds the state from the journal, does each step the
// decision logic asks for through the ports, writes what it leads to, and ends with a final state.
// Nothing outlives the call.

import { Effect, Queue, Stream } from 'effect'

import {
  accept,
  type AssistantPart,
  opensConversation,
  type FinalState,
  type Input,
  interruption,
  type Limits,
  next,
  reachedInputErrors,
  record,
} from './decide.ts'
import {
  describeFailure,
  failureRecord,
  InvalidInput,
  type ModelFailure,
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
  type ToolRun,
  Tools,
} from './ports.ts'
import { type CallState, extend, replay, type State } from './state.ts'
import {
  CALL_TOOL,
  reachedTool,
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
  /** A model or tool failure, also written into the journal where the model sees it. */
  | { type: 'port_failure'; failure: ModelFailure | ToolFailure; callId?: string }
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
        state = extend(state, items)
        for (const item of items) yield* emit({ type: 'item', item })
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
    const accepted = accept(
      state,
      input,
      {
        conversationId,
        freeText: input.opening?.freeText ?? config.freeText ?? 'direct',
        toolMode: openingMode,
        instructions: config.instructions ?? '',
        // The open mode lists its tools again at each call, so it needs none when it opens.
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
     * declaration is the one written when the conversation opened; in the open mode the tools are
     * listed again, since they can be added at any time.
     */
    const resolve = (call: CallState, toolMode: ToolMode, opened: State['opened']) =>
      Effect.gen(function* () {
        const reached = reachedTool(call, toolMode)
        const specs: readonly ToolSpec[] =
          toolMode === 'open' ? yield* listTools() : (opened?.specs ?? [])
        const spec = specs.find((t) => t.name === reached.tool)
        const passed = spec ? withoutBackground(reached.input, spec.modes) : reached.input
        return { tool: reached.tool, input: passed, spec, specs }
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
      const step = next(state, at, limits, roomOf(opened))
      const before = state.lastId
      // An interruption leaves no call to check or run and no answer to ask for.
      if (stopping && step.type !== 'write' && step.type !== 'finish') {
        return yield* Effect.die(new Error(`the ${step.type} step came after a stop`))
      }
      switch (step.type) {
        case 'finish':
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
              const unfit = reachedInputErrors(step.call, toolMode, target.specs)
              if (unfit !== undefined) return { unfit }
              return yield* permissions.check({
                conversationId,
                callId: step.call.callId,
                tool: target.tool,
                input: target.input,
                mode: step.call.mode,
                annotations: target.spec?.annotations ?? {},
                meta: target.spec?.meta ?? {},
                trust: state.trust,
                at,
              })
            }),
          )
          if (answer === STOPPED) {
            yield* stopHere([])
            continue
          }
          const { callId } = step.call
          yield* write(
            record(
              state,
              'unfit' in answer
                ? { type: 'unfit', callId, error: answer.unfit, at }
                : { type: 'permission', callId, answer, at },
              limits,
            ),
          )
          break
        }
        case 'run_tool': {
          const call = step.call
          let limitMs: number | undefined
          const outcome = yield* stoppable<ToolRun | ToolFailure, never, Services>(
            options.stop,
            Effect.gen(function* () {
              const target = yield* resolve(call, toolMode, opened)
              limitMs = target.spec?.backgroundLimitMs
              if (toolMode === 'open' && call.tool === SEARCH_TOOL.name) {
                const query = (call.input as { query?: unknown } | null)?.query
                return {
                  type: 'done',
                  output: textParts(searchResult(target.specs, query)),
                } as const
              }
              if (toolMode === 'open' && !target.spec) {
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
                mode: call.mode,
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

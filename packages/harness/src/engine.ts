// `send` around the decision logic: it rebuilds the state from the journal, does each step the
// decision logic asks for through the ports, writes what it leads to, and ends with a final state.
// Nothing outlives the call.

import { Effect, Queue, Stream } from 'effect'

import {
  accept,
  type AssistantPart,
  type FinalState,
  type Input,
  type Limits,
  next,
  record,
} from './decide.ts'
import {
  InvalidInput,
  type ModelFailure,
  type SendFailure,
  type ToolFailure,
  UnknownCall,
} from './failures.ts'
import { closestReasoning, compactionThreshold } from './fit.ts'
import { deterministicUuid } from './ids.ts'
import type { FreeText, Item, Part, ToolMode, Trust } from './journal.ts'
import { Journal, Model, type ModelRequest, Permissions, type ToolRun, Tools } from './ports.ts'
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

type Services = Model | Tools | Permissions | Journal

const textParts = (t: string): Part[] => [{ type: 'text', text: t }]

function triggerTrust(state: State): Trust {
  const trigger = state.items.find((i) => i.id === state.triggerId)
  return trigger?.kind === 'context' || trigger?.kind === 'agent_message' ? trigger.trust : 'owner'
}

const failureText = (failure: ModelFailure | ToolFailure) =>
  failure._tag === 'AdapterCrashed' ? `the ${failure.port} adapter crashed` : failure.message

/**
 * Handles one input of a conversation. Every event goes through `emit`, the final state last;
 * a failure ends the call without a final state, and the journal keeps what was written before it.
 */
export const run = (
  config: HarnessConfig,
  conversationId: string,
  input: Input,
  emit: (event: HarnessEvent) => Effect.Effect<void>,
): Effect.Effect<FinalState, SendFailure, Services> =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const model = yield* Model
    const tools = yield* Tools
    const permissions = yield* Permissions
    const limits = config.limits ?? {}

    let state = replay(yield* journal.read(conversationId))

    const write = (items: readonly Item[]) =>
      Effect.gen(function* () {
        if (items.length === 0) return
        yield* journal.append(conversationId, state.lastId, items)
        state = extend(state, items)
        for (const item of items) yield* emit({ type: 'item', item })
      })

    const accepted = accept(
      state,
      input,
      {
        conversationId,
        freeText: input.opening?.freeText ?? config.freeText ?? 'direct',
        toolMode: input.opening?.toolMode ?? config.toolMode ?? 'fixed',
        instructions: config.instructions ?? '',
        tools: state.opened ? [] : yield* tools.list(conversationId),
      },
      limits,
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

    /** Streams one response, passing deltas on; a failure is reported, then returned as text. */
    function callModel(request: ModelRequest) {
      const parts: AssistantPart[] = []
      return model.stream(request).pipe(
        Stream.runForEach((event) =>
          event.type === 'part' ? Effect.sync(() => void parts.push(event.part)) : emit(event),
        ),
        Effect.as<{ parts: AssistantPart[] } | { failure: string }>({ parts }),
        Effect.catch((failure: ModelFailure) =>
          emit({ type: 'port_failure', failure }).pipe(
            Effect.as({ failure: failureText(failure) }),
          ),
        ),
      )
    }

    /**
     * The tool a call reaches, its declaration and the input it receives. In the fixed mode the
     * declaration is the one written when the conversation opened; in the open mode the tools are
     * listed again, since they can be added at any time.
     */
    const resolve = (call: CallState, toolMode: ToolMode, opened: State['opened']) =>
      Effect.gen(function* () {
        const reached = reachedTool(call, toolMode)
        const specs: readonly ToolSpec[] =
          toolMode === 'open' ? yield* tools.list(conversationId) : (opened?.specs ?? [])
        const spec = specs.find((t) => t.name === reached.tool)
        const passed = spec ? withoutBackground(reached.input, spec.modes) : reached.input
        return { tool: reached.tool, input: passed, spec, specs }
      })

    const at = input.at
    while (true) {
      const opened = state.opened
      const instructions = opened?.instructions ?? ''
      const toolMode = opened?.toolMode ?? 'fixed'
      const prefixChars = instructions.length + JSON.stringify(opened?.tools ?? []).length
      const compactAbove = compactionThreshold(model.contextSize, prefixChars, limits.compactAbove)
      // With no limit set, one result may take at most half of what the view may hold, so that a
      // single large result cannot leave a turn too big to send.
      const step = next(state, at, {
        ...limits,
        compactAbove,
        resultChars: limits.resultChars ?? Math.max(1, Math.floor(compactAbove / 2)),
      })
      const before = state.lastId
      switch (step.type) {
        case 'finish':
          yield* emit({ type: 'final', final: step.final })
          return step.final
        case 'write':
          yield* write(step.items)
          break
        case 'check_permission': {
          const target = yield* resolve(step.call, toolMode, opened)
          const answer = yield* permissions.check({
            conversationId,
            callId: step.call.callId,
            tool: target.tool,
            input: target.input,
            mode: step.call.mode,
            annotations: target.spec?.annotations ?? {},
            meta: target.spec?.meta ?? {},
            trust: triggerTrust(state),
            at,
          })
          yield* write(
            record(state, { type: 'permission', callId: step.call.callId, answer, at }, limits),
          )
          break
        }
        case 'run_tool': {
          const call = step.call
          const outcome: ToolRun | ToolFailure = yield* Effect.gen(function* () {
            const target = yield* resolve(call, toolMode, opened)
            if (toolMode === 'open' && call.tool === SEARCH_TOOL.name) {
              const query = (call.input as { query?: unknown } | null)?.query
              return { type: 'done', output: textParts(searchResult(target.specs, query)) } as const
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
            })
          }).pipe(Effect.catch((failure) => Effect.succeed(failure)))
          if ('_tag' in outcome) {
            yield* emit({ type: 'port_failure', failure: outcome, callId: call.callId })
            const output = textParts(`The tool failed: ${failureText(outcome)}`)
            yield* write(
              record(state, { type: 'tool_done', callId: call.callId, output, isError: true, at }),
            )
          } else if (outcome.type === 'running') {
            yield* write(record(state, { type: 'tool_running', callId: call.callId, at }, limits))
          } else {
            yield* write(
              record(
                state,
                {
                  type: 'tool_done',
                  callId: call.callId,
                  output: outcome.output,
                  ...(outcome.isError ? { isError: true } : {}),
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
          const answer = yield* callModel({
            conversationId,
            instructions,
            tools: opened?.tools ?? [],
            toolSearch: toolMode === 'open',
            view: [...step.view, summaryRequest],
          })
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
          yield* write(
            record(
              state,
              failure !== undefined
                ? { type: 'model_failed', error: failure, at }
                : { type: 'summary', from: step.from, to: step.to, summary, at },
            ),
          )
          break
        }
        case 'call_model': {
          const reasoning = closestReasoning(step.reasoning, model.reasoningLevels)
          const answer = yield* callModel({
            conversationId,
            instructions,
            tools: step.tools,
            toolSearch: toolMode === 'open',
            view: step.view,
            ...(reasoning ? { reasoning } : {}),
          })
          if ('failure' in answer) {
            yield* write(record(state, { type: 'model_failed', error: answer.failure, at }))
            break
          }
          const asksCallTool = answer.parts.some(
            (p) => p.type === 'tool_call' && p.tool === CALL_TOOL.name,
          )
          const specs =
            toolMode === 'open' && asksCallTool ? yield* tools.list(conversationId) : undefined
          yield* write(
            record(state, {
              type: 'model_response',
              parts: answer.parts,
              ...(specs ? { specs } : {}),
              at,
            }),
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
): Stream.Stream<HarnessEvent, SendFailure, Services> =>
  Stream.callback<HarnessEvent, SendFailure, Services>(
    (queue) =>
      run(config, conversationId, input, (event) =>
        Queue.offer(queue, event).pipe(Effect.asVoid),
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

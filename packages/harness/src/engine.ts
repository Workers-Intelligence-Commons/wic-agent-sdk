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
import { type ModelFailure, type SendFailure, type ToolFailure, UnknownCall } from './failures.ts'
import { deterministicUuid } from './ids.ts'
import {
  type FreeText,
  type Item,
  type Part,
  REASONING_LEVELS,
  type ReasoningLevel,
  type ToolMode,
  type Trust,
} from './journal.ts'
import { Journal, Model, type ModelRequest, Permissions, type ToolRun, Tools } from './ports.ts'
import { type CallState, extend, replay, type State } from './state.ts'
import { CALL_TOOL, presentTool, SEARCH_TOOL, type ToolSpec } from './tools.ts'
import type { ViewEntry } from './view.ts'

/** What the application sets once, for every conversation the harness serves. */
export type HarnessConfig = {
  instructions?: string
  limits?: Limits
  /** Chosen when a conversation opens, then kept in its journal. Default `direct`. */
  freeText?: FreeText
  /** Chosen when a conversation opens, then kept in its journal. Default `fixed`. */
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

/**
 * Characters per token, low on purpose: the harness estimates sizes in characters, and an
 * estimate that runs short would let a request exceed the model's context.
 */
const CHARS_PER_TOKEN = 3
/** Share of the context kept for the response. */
const RESPONSE_SHARE = 0.25

/**
 * Size of the view, in characters, beyond which the past is summarized: what the model's context
 * leaves once the instructions, the tool list and the room for the response are taken.
 */
export function compactionThreshold(
  contextSize: number,
  prefixChars: number,
  configured: number | undefined,
): number {
  const fromModel = Math.max(
    0,
    Math.floor(contextSize * CHARS_PER_TOKEN * (1 - RESPONSE_SHARE)) - prefixChars,
  )
  return configured === undefined ? fromModel : Math.min(configured, fromModel)
}

const rank = (level: ReasoningLevel) => REASONING_LEVELS.indexOf(level)

/** The supported level closest to the chosen one, the lower one on a tie. */
export function closestReasoning(
  chosen: ReasoningLevel | undefined,
  supported: readonly ReasoningLevel[],
): ReasoningLevel | undefined {
  if (chosen === undefined || supported.includes(chosen)) return chosen
  const distance = (level: ReasoningLevel) => Math.abs(rank(level) - rank(chosen))
  return supported.toSorted((a, b) => distance(a) - distance(b) || rank(a) - rank(b))[0]
}

const SUMMARY_PROMPT =
  'Summarize the conversation so far for your own later use: what was asked, what was done, what was found, and what is still open. Keep names, numbers and decisions exactly.'

const textParts = (t: string): Part[] => [{ type: 'text', text: t }]

/** Tools whose name or description holds the most words of the query, best first. */
export function searchTools(specs: readonly ToolSpec[], query: string): ToolSpec[] {
  const words = query.toLowerCase().split(/\W+/u).filter(Boolean)
  return specs
    .map((spec) => {
      const haystack = `${spec.name} ${spec.description}`.toLowerCase()
      return { spec, score: words.filter((w) => haystack.includes(w)).length }
    })
    .filter((s) => s.score > 0)
    .toSorted((a, b) => b.score - a.score || (a.spec.name < b.spec.name ? -1 : 1))
    .map((s) => s.spec)
}

function triggerTrust(state: State): Trust {
  const trigger = state.items.find((i) => i.id === state.triggerId)
  return trigger?.kind === 'context' || trigger?.kind === 'agent_message' ? trigger.trust : 'owner'
}

/** The tool a call reaches and its input: in the open mode, `call_tool` names them. */
function target(call: CallState, toolMode: ToolMode): { tool: string; input: unknown } {
  if (toolMode !== 'open' || call.tool !== CALL_TOOL.name)
    return { tool: call.tool, input: call.input }
  const input = (call.input ?? {}) as { name?: unknown; input?: unknown }
  return { tool: typeof input.name === 'string' ? input.name : '', input: input.input ?? {} }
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
    const instructions = config.instructions ?? ''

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
        freeText: config.freeText ?? 'direct',
        toolMode: config.toolMode ?? 'fixed',
        tools: state.opened ? [] : yield* tools.list(conversationId),
      },
      limits,
    )
    if ('failure' in accepted) {
      return yield* Effect.fail(new UnknownCall({ callId: accepted.failure.callId }))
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

    const at = input.at
    while (true) {
      const opened = state.opened
      const prefixChars = instructions.length + JSON.stringify(opened?.tools ?? []).length
      const step = next(state, at, {
        ...limits,
        compactAbove: compactionThreshold(model.contextSize, prefixChars, limits.compactAbove),
      })
      switch (step.type) {
        case 'finish':
          yield* emit({ type: 'final', final: step.final })
          return step.final
        case 'write':
          yield* write(step.items)
          break
        case 'check_permission': {
          const toolMode = opened?.toolMode ?? 'fixed'
          const reached = target(step.call, toolMode)
          const spec = (yield* tools.list(conversationId)).find((t) => t.name === reached.tool)
          const answer = yield* permissions.check({
            conversationId,
            callId: step.call.callId,
            tool: reached.tool,
            input: reached.input,
            mode: step.call.mode,
            annotations: spec?.annotations ?? {},
            meta: spec?.meta ?? {},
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
          const toolMode = opened?.toolMode ?? 'fixed'
          const outcome: ToolRun | ToolFailure = yield* Effect.gen(function* () {
            const specs = yield* tools.list(conversationId)
            if (toolMode === 'open' && call.tool === SEARCH_TOOL.name) {
              const query = String((call.input as { query?: unknown } | null)?.query ?? '')
              const found = searchTools(specs, query).map(presentTool)
              const text = found.length > 0 ? JSON.stringify(found) : 'No tool matches.'
              return { type: 'done', output: textParts(text) } satisfies ToolRun
            }
            const reached = target(call, toolMode)
            if (!specs.some((t) => t.name === reached.tool)) {
              return {
                type: 'done',
                output: textParts(`There is no tool named ${reached.tool}.`),
                isError: true,
              } satisfies ToolRun
            }
            return yield* tools.run({
              conversationId,
              callId: call.callId,
              ...reached,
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
            toolSearch: opened?.toolMode === 'open',
            view: [...step.view, summaryRequest],
          })
          if ('failure' in answer) {
            yield* write(record(state, { type: 'model_failed', error: answer.failure, at }))
          } else {
            const summary = answer.parts
              .flatMap((p) => (p.type === 'text' ? [p.text] : []))
              .join('')
            yield* write(
              record(state, { type: 'summary', from: step.from, to: step.to, summary, at }),
            )
          }
          break
        }
        case 'call_model': {
          const reasoning = closestReasoning(step.reasoning, model.reasoningLevels)
          const answer = yield* callModel({
            conversationId,
            instructions,
            tools: step.tools,
            toolSearch: opened?.toolMode === 'open',
            view: step.view,
            ...(reasoning ? { reasoning } : {}),
          })
          yield* write(
            record(
              state,
              'failure' in answer
                ? { type: 'model_failed', error: answer.failure, at }
                : { type: 'model_response', parts: answer.parts, at },
            ),
          )
          break
        }
      }
    }
  })

/** The Effect entry point: the events of one call to `send`, the final state last. */
export const send = (
  config: HarnessConfig,
  conversationId: string,
  input: Input,
): Stream.Stream<HarnessEvent, SendFailure, Services> =>
  Stream.callback<HarnessEvent, SendFailure, Services>((queue) =>
    run(config, conversationId, input, (event) =>
      Queue.offer(queue, event).pipe(Effect.asVoid),
    ).pipe(
      Effect.matchEffect({
        onSuccess: () => Queue.end(queue),
        onFailure: (failure) => Queue.fail(queue, failure),
      }),
    ),
  )

/** The state of a conversation, rebuilt from its journal without calling the model or a tool. */
export const replayConversation = (conversationId: string) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    return replay(yield* journal.read(conversationId))
  })

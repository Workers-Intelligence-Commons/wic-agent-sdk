// The decision logic: from the state of a conversation and what just happened, the items to append
// and the next thing to do. Pure: no clock, no randomness, no I/O.

import { canonicalJson, deterministicUuid } from './ids.ts'
import type {
  CallMode,
  FreeText,
  Item,
  ItemBody,
  ModelFailureRecord,
  ModelUsage,
  Part,
  PermissionAnswer,
  PresentedTool,
  ReasoningLevel,
  ToolMode,
  Trust,
} from './journal.ts'
import { DEFAULT_SCRIPT_LIMITS, type ScriptLimits } from './script-job.ts'
import {
  type CallState,
  findCall,
  isBehind,
  isOpen,
  openCalls,
  scriptResults,
  type State,
} from './state.ts'
import {
  CALL_TOOL,
  callMode,
  LIST_FUNCTIONS_TOOL,
  presentedTools,
  reachedTool,
  RUN_SCRIPT_TOOL,
  SAY_TOOL,
  type ToolSpec,
  withoutBackground,
} from './tools.ts'
import { inputErrors } from './validate.ts'
import { boundedInputErrors } from './validate-bounded.ts'
import { compactionRange, modelView, type ViewEntry, viewSize } from './view.ts'

/** The closed list of what an application sends to a conversation. */
export type InputBody =
  | { type: 'message'; parts: Part[]; reasoning?: ReasoningLevel }
  /**
   * With `defer`, the context is written without starting a turn: it reaches the model with the
   * next call, whatever starts it.
   */
  | { type: 'context'; role: 'system' | 'user'; trust: Trust; parts: Part[]; defer?: boolean }
  | { type: 'agent_message'; agent: string; trust: Trust; parts: Part[] }
  /**
   * `trust` is that of whoever produced the outcome, such as another agent's answer; it becomes the
   * trust of the turn the outcome starts. Without it, the turn keeps the trust it had.
   */
  | { type: 'tool_outcome'; callId: string; output: Part[]; isError?: boolean; trust?: Trust }
  | {
      type: 'permission'
      callId: string
      decision: { answer: 'allow' } | { answer: 'deny'; reason: string }
      decidedBy: string
    }
  /** The answer to the question a call's tool asked; the call then runs again with it. */
  | { type: 'tool_answer'; callId: string; answer: unknown }
  | { type: 'interrupt' }
  /** After a wake-up, a spent budget of model calls or a failed model call. */
  | { type: 'resume' }
  /** At or after the time of a `deadline` final state, so the calls that waited too long fail. */
  | { type: 'timeout' }

/**
 * Every input carries the current time, as an ISO 8601 date. A message, context or agent message
 * with a `key` is written once whatever its time: given again under the same key, it writes
 * nothing, which lets a sender that retries deliver it once. `opening` is read only by the input
 * that opens the conversation.
 */
export type Input = InputBody & {
  at: string
  key?: string
  opening?: { freeText?: FreeText; toolMode?: ToolMode }
}

/** Whether the input writes the item that opens a conversation not yet open. */
export const opensConversation = (input: Input): boolean =>
  (input.type === 'message' || input.type === 'context' || input.type === 'agent_message') &&
  !Number.isNaN(Date.parse(input.at))

/** Choices made when a conversation is created; the first input writes them into the journal. */
export type Conversation = {
  conversationId: string
  freeText: FreeText
  toolMode: ToolMode
  instructions: string
  tools: readonly ToolSpec[]
}

export type Limits = {
  /** Model responses per turn; past it the harness asks to be called back. */
  modelCalls?: number
  /** Characters of text kept from a tool result or outcome. */
  resultChars?: number
  /**
   * How long a call may wait for a permission decision, or an awaited call for its outcome, before
   * it fails. A running background call has its own deadline, from its tool's `backgroundLimitMs`.
   */
  waitMs?: number
  /** Size of the model view, in characters, beyond which the past is summarized. */
  compactAbove?: number
  /** What one script of the script mode may use, where it differs from the default limits. */
  script?: Partial<ScriptLimits>
}

export type InputFailure =
  | { _tag: 'UnknownCall'; callId: string }
  | { _tag: 'InvalidInput'; message: string }

/** The limits of a script, each one given or by default. */
export const scriptLimits = (limits: Limits): ScriptLimits => ({
  ...DEFAULT_SCRIPT_LIMITS,
  ...limits.script,
})

/** The items an input appends. An input already in the journal, or no longer relevant, appends none. */
export type Accepted = { items: Item[] } | { failure: InputFailure }

export type AssistantPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text?: string; opaque?: { provider: string; data: unknown } }
  | { type: 'tool_call'; callId: string; tool: string; input: unknown }

/** What the harness learns from the work it did itself during a call to `send`. */
export type Report =
  /** `mode` is the way of the tool as it is now, for a call written before its tool was listed. */
  (
    | { type: 'permission'; callId: string; answer: PermissionAnswer; mode?: CallMode }
    /**
     * In the open mode, `specs` is the tool list read for this response: the modes and input schema
     * of the tools `call_tool` reaches come from it.
     */
    | {
        type: 'model_response'
        parts: AssistantPart[]
        specs?: readonly ToolSpec[] | undefined
        usage?: ModelUsage | undefined
      }
    /**
     * The response was stopped before its end: `parts` are what had streamed. Its calls are left
     * out, so none of them runs.
     */
    | { type: 'model_stopped'; parts: AssistantPart[] }
    | {
        type: 'model_failed'
        error: string
        failure?: ModelFailureRecord | undefined
        usage?: ModelUsage | undefined
      }
    | { type: 'tool_done'; callId: string; output: Part[]; isError?: boolean; display?: unknown }
    /**
     * The tool will deliver its outcome later, as an input. `limitMs` is how long a background call
     * may run, from its tool's `backgroundLimitMs`.
     */
    | { type: 'tool_running'; callId: string; limitMs?: number }
    /**
     * The script waits for its calls: `calls` are those it has just made, and `image` is the SHA-256
     * of the image the engine gave.
     */
    | {
        type: 'script_waiting'
        callId: string
        calls: readonly { name: string; input: unknown }[]
        image?: string | undefined
      }
    /** The engine is about to run the script. */
    | { type: 'script_started'; callId: string }
    /** The call does not fit the tools there are, so its permission is not asked and it reaches none. */
    | { type: 'call_rejected'; callId: string; error: string }
    | { type: 'script_done'; callId: string; value: unknown }
    | { type: 'script_failed'; callId: string; message: string }
    /** The tool needs an answer before it can finish; the call waits for a `tool_answer` input. */
    | { type: 'tool_question'; callId: string; question: unknown; state?: unknown }
    | { type: 'summary'; from: string; to: string; summary: string; usage?: ModelUsage | undefined }
  ) & { at: string }

/** What the harness waits for when a call to `send` ends. */
export type FinalState =
  | { type: 'done' }
  | { type: 'waiting'; callIds: string[] }
  /**
   * The work is not finished: the budget of model calls is spent, or the model call failed. A
   * `resume` input goes on.
   */
  | { type: 'call_back' }
  /** The application sends a `timeout` input at `at` or later, so the waiting calls fail. */
  | { type: 'deadline'; at: string; callIds: string[] }
  /**
   * The last response of the turn and its results alone no longer fit the model's context, so
   * nothing left can be summarized. The application decides what follows, for example an
   * interrupt, or a resume with a larger model.
   */
  | { type: 'context_exceeded' }

export type Next =
  | { type: 'write'; items: Item[] }
  | { type: 'check_permission'; call: CallState }
  | { type: 'run_tool'; call: CallState }
  | { type: 'run_script'; call: CallState }
  | { type: 'summarize'; from: string; to: string; view: ViewEntry[] }
  | {
      type: 'call_model'
      view: ViewEntry[]
      tools: ReturnType<typeof presentedTools>
      reasoning?: ReasoningLevel
    }
  | { type: 'finish'; final: FinalState }

/** Builds items chained after the last item of a state. */
function writer(state: State, conversationId: string, at: string) {
  const items: Item[] = []
  let previous = state.lastId
  return {
    items,
    add(body: ItemBody, id?: string) {
      const item = {
        id: id ?? deterministicUuid(['wic/item/1', conversationId, previous, body]),
        at,
        ...body,
      } as Item
      items.push(item)
      previous = item.id
    },
  }
}

const text = (t: string): Part[] => [{ type: 'text', text: t }]

function truncate(output: Part[], limit: number | undefined): Part[] {
  if (limit === undefined) return output
  let left = limit
  const out: Part[] = []
  for (const part of output) {
    if (part.type !== 'text') {
      out.push(part)
      continue
    }
    if (part.text.length <= left) {
      out.push(part)
      left -= part.text.length
      continue
    }
    // A cut between the two halves of a surrogate pair would leave a lone half in the journal.
    const end = /[\uD800-\uDBFF]/u.test(part.text[left - 1] ?? '') ? left - 1 : left
    const kept = part.text.slice(0, end)
    out.push({ type: 'text', text: `${kept}\n[${part.text.length - kept.length} characters cut]` })
    left = 0
  }
  return out
}

/** Gives a call its result, or a background call its outcome, unless it has it already. */
function close(
  w: ReturnType<typeof writer>,
  call: CallState,
  output: Part[],
  isError: boolean,
  trust?: Trust,
  display?: unknown,
) {
  const extra = {
    ...(isError ? { isError: true } : {}),
    ...(trust ? { trust } : {}),
    ...(display !== undefined ? { display } : {}),
  }
  if (call.result === 'none') w.add({ kind: 'tool_result', callId: call.callId, output, ...extra })
  else if (call.result === 'receipt' && !call.outcome) {
    w.add({ kind: 'tool_outcome', callId: call.callId, output, ...extra })
  }
}

const RECEIPT_RUNNING = 'Running in the background. Its outcome will arrive later as a message.'
const RECEIPT_PENDING =
  'Waiting for permission. The decision, then the outcome, will arrive later as a message.'

function permissionItems(
  w: ReturnType<typeof writer>,
  call: CallState,
  answer: PermissionAnswer,
  mode: CallMode = call.mode,
) {
  // The call of a script waits for its outcome whatever way its tool has.
  const settled = call.within === undefined && mode !== call.mode ? { mode } : {}
  w.add({ kind: 'permission', callId: call.callId, ...settled, ...answer })
  if (answer.answer === 'deny') {
    close(w, call, text(`Permission denied: ${answer.reason}`), true)
  } else if ((settled.mode ?? call.mode) === 'background' && call.result === 'none') {
    const receipt = answer.answer === 'allow' ? RECEIPT_RUNNING : RECEIPT_PENDING
    w.add({ kind: 'tool_result', callId: call.callId, output: text(receipt), receipt: true })
  }
}

/** The outcome of an allowed call, from the tool itself or from an input. */
function outcomeItems(
  w: ReturnType<typeof writer>,
  call: CallState,
  output: Part[],
  isError: boolean | undefined,
  limits: Limits,
  trust?: Trust,
  display?: unknown,
) {
  if (call.permission !== 'allow') return
  close(w, call, truncate(output, limits.resultChars), isError === true, trust, display)
}

/** Characters kept of what a script is told about a call that reached no tool. */
const REJECTION_CHARS = 2_000

/** Text of a result, as a script receives it and as its limits count it. */
export const outputText = (output: readonly Part[]): string =>
  output.every((p) => p.type === 'text')
    ? output.map((p) => p.text).join('\n')
    : canonicalJson(output)

/**
 * The result of a function a script called, whole: a script reads all of it, and a cut would break
 * the data it holds. One that passes what the script may still receive becomes an error.
 */
function functionResult(
  state: State,
  within: string,
  output: Part[],
  limits: Limits,
): { output: Part[]; isError?: true } {
  const received = scriptResults(state, within).reduce(
    (sum, r) => sum + outputText(r.item.output).length,
    0,
  )
  const size = outputText(output).length
  const max = scriptLimits(limits).answersChars
  if (received + size <= max) return { output }
  const message = `The call was made, but its result holds ${size} characters, and the results of one script may hold ${max} together, of which ${received} are used. Ask for less, or use another script.`
  return { output: text(message), isError: true }
}

/**
 * What the functions of a script may have done, for the model, which sees only the end of the
 * script. A call that was allowed and has no outcome may have reached its tool, so it counts.
 */
function callsMade(state: State, script: CallState): string {
  const counts = new Map<string, { made: number; failed: number; open: number }>()
  const failed = new Set(
    scriptResults(state, script.callId).flatMap((r) => (r.item.isError ? [r.item.callId] : [])),
  )
  for (const call of state.calls) {
    if (call.within !== script.callId) continue
    const isDone = call.result === 'final'
    const said = call.permission === 'unchecked' && isDone && !failed.has(call.callId)
    if (call.permission !== 'allow' && !said) continue
    const count = counts.get(call.tool) ?? { made: 0, failed: 0, open: 0 }
    count.made++
    if (failed.has(call.callId)) count.failed++
    if (!isDone) count.open++
    counts.set(call.tool, count)
  }
  if (counts.size === 0) return 'None of its functions had run.'
  const list = [...counts].map(([tool, { made, failed: errors, open }]) => {
    const notes = [
      errors > 0 ? `${errors} failed` : '',
      open > 0 ? `${open} without outcome, which may have taken effect` : '',
    ]
    const detail = [`${made} ${made === 1 ? 'call' : 'calls'}`, ...notes].filter(Boolean)
    return `${tool} (${detail.join(', ')})`
  })
  return `Before that, it had called: ${list.join('; ')}.`
}

/**
 * How long after the input that led to it a run may still go on, when only an input that brings
 * nothing asks, besides the time a script may compute. The run starts after the model has answered,
 * so this leaves room for a long answer.
 */
const RUN_ENDS_MS = 2 * 60_000

/** What the model is told of a script whose run has a start and no end. */
const CUT_SHORT =
  'The script was cut short while it was computing, either because it computed for too long or because something else stopped it, such as another input. It was not run again. If you write it again, do less in one script.'

/** Ends a script that has no result, and the calls it still had. */
function failScript(
  w: ReturnType<typeof writer>,
  state: State,
  script: CallState,
  message: string,
  limits: Limits,
) {
  for (const call of openCalls(state)) {
    if (call.within === script.callId) close(w, call, text('The script ended before.'), true)
  }
  const output = text(`${message}\n${callsMade(state, script)}`)
  close(w, script, truncate(output, limits.resultChars), true)
}

function budgetSpent(state: State, limits: Limits): boolean {
  return limits.modelCalls !== undefined && state.modelCalls >= limits.modelCalls
}

/**
 * Fails the calls that wait and ends the need for an answer. A background call that already runs
 * keeps running: its outcome may still arrive. So does a script in the background, with its calls,
 * when it only waits for calls that already run.
 */
function interruptItems(w: ReturnType<typeof writer>, state: State) {
  const open = openCalls(state)
  const kept = new Set(
    open.flatMap((script) => {
      const calls = open.filter((c) => c.within === script.callId)
      const goesOn =
        script.result === 'receipt' &&
        script.script?.due === false &&
        calls.length > 0 &&
        calls.every((c) => c.running)
      return goesOn ? [script, ...calls] : []
    }),
  )
  const stopped = open.filter((c) => !(c.result === 'receipt' && c.running) && !kept.has(c))
  if (stopped.length === 0 && !state.needsAnswer) return
  for (const call of stopped) {
    const made = call.script ? ` ${callsMade(state, call)}` : ''
    close(w, call, text(`Interrupted.${made}`), true)
  }
  w.add({ kind: 'interrupted' })
}

/** The items an interruption appends, as the `interrupt` input writes them. */
export function interruption(state: State, at: string): Item[] {
  const w = writer(state, state.opened?.conversationId ?? '', at)
  interruptItems(w, state)
  return w.items
}

/** The items an input appends to a conversation. */
export function accept(
  state: State,
  input: Input,
  conversation: Conversation,
  limits: Limits = {},
): Accepted {
  if (Number.isNaN(Date.parse(input.at))) {
    return { failure: { _tag: 'InvalidInput', message: `"${input.at}" is not an ISO 8601 date.` } }
  }
  const conversationId = state.opened?.conversationId ?? conversation.conversationId
  const clash =
    !state.opened &&
    conversation.freeText === 'private' &&
    conversation.toolMode === 'fixed' &&
    conversation.tools.some((t) => t.name === SAY_TOOL.name)
  if (clash && opensConversation(input)) {
    return {
      failure: {
        _tag: 'InvalidInput',
        message: `In the private mode the harness provides ${SAY_TOOL.name}, so no tool of the fixed list may have that name.`,
      },
    }
  }
  const w = writer(state, conversationId, input.at)
  const open = () => {
    if (state.opened) return
    const { freeText, toolMode } = conversation
    w.add({
      kind: 'opened',
      conversationId,
      freeText,
      toolMode,
      instructions: conversation.instructions,
      tools: presentedTools(freeText, toolMode, conversation.tools),
      specs: toolMode === 'fixed' ? [...conversation.tools] : [],
    })
  }
  const fromInput = (body: ItemBody) => {
    const id =
      input.key !== undefined
        ? deterministicUuid(['wic/input-key/1', conversationId, input.key])
        : deterministicUuid(['wic/input/1', conversationId, input.at, body])
    if (state.items.some((i) => i.id === id)) return
    open()
    w.add(body, id)
  }
  switch (input.type) {
    case 'message':
      fromInput({
        kind: 'message',
        parts: input.parts,
        ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      })
      break
    case 'context':
      fromInput({
        kind: 'context',
        role: input.role,
        trust: input.trust,
        parts: input.parts,
        ...(input.defer ? { defer: true } : {}),
      })
      break
    case 'agent_message':
      fromInput({
        kind: 'agent_message',
        agent: input.agent,
        trust: input.trust,
        parts: input.parts,
      })
      break
    case 'tool_outcome': {
      const call = findCall(state, input.callId)
      if (!call) return { failure: { _tag: 'UnknownCall', callId: input.callId } }
      // The outcome of a script comes from its engine alone.
      if (call.script) break
      if (call.within === undefined) {
        outcomeItems(w, call, input.output, input.isError, limits, input.trust)
      } else if (call.permission === 'allow') {
        const result = functionResult(state, call.within, input.output, limits)
        close(w, call, result.output, result.isError ?? input.isError === true, input.trust)
      }
      break
    }
    case 'permission': {
      const call = findCall(state, input.callId)
      if (!call) return { failure: { _tag: 'UnknownCall', callId: input.callId } }
      if (call.permission !== 'pending' || !isOpen(call)) break
      permissionItems(
        w,
        call,
        input.decision.answer === 'allow'
          ? { answer: 'allow', decidedBy: input.decidedBy }
          : { answer: 'deny', reason: input.decision.reason, decidedBy: input.decidedBy },
      )
      break
    }
    case 'tool_answer': {
      const call = findCall(state, input.callId)
      if (!call) return { failure: { _tag: 'UnknownCall', callId: input.callId } }
      if (!call.asking || !isOpen(call)) break
      w.add({ kind: 'tool_answer', callId: call.callId, answer: input.answer })
      break
    }
    case 'interrupt':
      interruptItems(w, state)
      break
    case 'resume':
      if (state.failed || (state.needsAnswer && budgetSpent(state, limits))) {
        w.add({ kind: 'resumed' })
      }
      break
    case 'timeout':
      // The calls past their deadline fail in `next`, which compares them with this input's time.
      break
  }
  return { items: w.items }
}

/**
 * Why a call's input does not fit its tool, or undefined. In the open mode, the input `call_tool`
 * passes is checked against the tool it reaches, when that tool is listed.
 */
function callInputErrors(
  presented: PresentedTool,
  part: { tool: string; input: unknown },
  toolMode: ToolMode,
  specs: readonly ToolSpec[] | undefined,
): string | undefined {
  const outer = inputErrors(presented.inputSchema, part.input)
  return outer || !specs ? outer : reachedInputErrors(part, toolMode, specs)
}

/**
 * Why the input that `call_tool` passes does not fit the tool it reaches, or undefined, also for a
 * call that does not go through `call_tool`.
 */
export function reachedInputErrors(
  part: { tool: string; input: unknown },
  toolMode: ToolMode,
  specs: readonly ToolSpec[],
): string | undefined {
  if (toolMode !== 'open' || part.tool !== CALL_TOOL.name) return undefined
  const reached = reachedTool(part, toolMode)
  const spec = specs.find((t) => t.name === reached.tool)
  if (!spec) return `There is no tool named ${reached.tool}.`
  return inputErrors(spec.inputSchema, withoutBackground(reached.input, spec.modes))
}

/**
 * The items of one model response. A call identifier that is empty or already in the conversation
 * gets a new one derived from the conversation, because the harness tells calls apart by it and
 * some providers reuse identifiers such as `call_0`. A call whose input does not fit its tool, or
 * that reaches through `call_tool` a tool missing from `specs`, gets its error result right after
 * the response. Without `specs`, those reached tools are checked before the permission of their
 * call is asked.
 */
function responseItems(
  w: ReturnType<typeof writer>,
  state: State,
  reported: readonly AssistantPart[],
  specs: readonly ToolSpec[] | undefined,
  usage: ModelUsage | undefined,
) {
  const opened = state.opened
  const toolMode = opened?.toolMode ?? 'fixed'
  const tools = opened?.tools ?? []
  const taken = new Set(state.calls.map((c) => c.callId))
  const rejected: { callId: string; error: string }[] = []
  // A response with no part is still a response: writing it ends the model's turn.
  const parts = reported.length > 0 ? reported : [{ type: 'text', text: '' } as const]
  parts.forEach((part, index) => {
    const counted = usage && index === parts.length - 1 ? { usage } : {}
    if (part.type === 'text') w.add({ kind: 'text', text: part.text, ...counted })
    else if (part.type === 'reasoning') {
      w.add({
        kind: 'reasoning',
        ...(part.text !== undefined ? { text: part.text } : {}),
        ...(part.opaque ? { opaque: part.opaque } : {}),
        ...counted,
      })
    } else {
      const callId =
        part.callId !== '' && !taken.has(part.callId)
          ? part.callId
          : deterministicUuid(['wic/call/1', opened?.conversationId ?? '', state.lastId, index])
      taken.add(callId)
      const presented = tools.find((t) => t.name === part.tool)
      const reached = reachedTool(part, toolMode)
      const viaCallTool = toolMode === 'open' && part.tool === CALL_TOOL.name
      const modes = viaCallTool
        ? specs?.find((t) => t.name === reached.tool)?.modes
        : presented?.modes
      w.add({
        kind: 'tool_call',
        callId,
        tool: part.tool,
        input: part.input,
        mode: callMode(modes, viaCallTool ? [part.input, reached.input] : [part.input]),
        ...counted,
      })
      const error = presented && callInputErrors(presented, part, toolMode, specs)
      if (error) rejected.push({ callId, error })
    }
  })
  for (const { callId, error } of rejected) {
    w.add({ kind: 'tool_result', callId, output: text(error), isError: true })
  }
}

/** The calls a script has just made, then the note that it waits. */
function scriptItems(
  w: ReturnType<typeof writer>,
  state: State,
  script: CallState,
  report: Extract<Report, { type: 'script_waiting' }>,
) {
  const conversationId = state.opened?.conversationId ?? ''
  const before = state.calls.filter((c) => c.within === script.callId).length
  report.calls.forEach(({ name, input }, i) => {
    const index = before + i
    const callId = deterministicUuid(['wic/function-call/1', conversationId, script.callId, index])
    w.add({ kind: 'function_call', callId, within: script.callId, tool: name, input })
  })
  w.add({
    kind: 'script_paused',
    callId: script.callId,
    ...(report.image !== undefined ? { image: report.image } : {}),
  })
}

/** Why the tools a conversation has now cannot take the call of a script; undefined when one can. */
export function functionErrors(
  state: State,
  call: CallState,
  spec: ToolSpec | undefined,
): string | undefined {
  if (!spec) {
    return `There is no function named ${call.tool}. ${LIST_FUNCTIONS_TOOL.name} lists them.`
  }
  const before = state.calls.slice(
    0,
    state.calls.findIndex((c) => c.callId === call.callId),
  )
  const same = before.filter((c) => c.within === call.within && c.tool === call.tool)
  const earlier = same.map((c) => c.input)
  return boundedInputErrors(spec.inputSchema, call.input, earlier)
}

/** Closes the call of a script that its tool never received. */
function rejectCall(
  w: ReturnType<typeof writer>,
  state: State,
  call: CallState,
  error: string,
  limits: Limits,
) {
  const said = truncate(text(error), REJECTION_CHARS)
  close(w, call, functionResult(state, call.within ?? '', said, limits).output, true)
}

/** The items that the result of the harness's own work appends. */
export function record(state: State, report: Report, limits: Limits = {}): Item[] {
  const w = writer(state, state.opened?.conversationId ?? '', report.at)
  switch (report.type) {
    case 'permission': {
      const call = findCall(state, report.callId)
      if (call?.permission === 'unchecked' && call.result === 'none') {
        permissionItems(w, call, report.answer, report.mode)
      }
      break
    }
    case 'model_response':
      responseItems(w, state, report.parts, report.specs, report.usage)
      break
    case 'model_stopped': {
      const kept = report.parts.filter((p) => p.type !== 'tool_call')
      kept.forEach((part, index) => {
        const stopped = index === kept.length - 1 ? { stopped: true as const } : {}
        if (part.type === 'text') w.add({ kind: 'text', text: part.text, ...stopped })
        else if (part.type === 'reasoning') {
          w.add({
            kind: 'reasoning',
            ...(part.text !== undefined ? { text: part.text } : {}),
            ...(part.opaque ? { opaque: part.opaque } : {}),
            ...stopped,
          })
        }
      })
      break
    }
    case 'model_failed':
      w.add({
        kind: 'model_failed',
        error: report.error,
        ...(report.failure ? { failure: report.failure } : {}),
        ...(report.usage ? { usage: report.usage } : {}),
      })
      break
    case 'tool_done': {
      const call = findCall(state, report.callId)
      if (!call) break
      if (call.within === undefined) {
        outcomeItems(w, call, report.output, report.isError, limits, undefined, report.display)
      } else if (call.permission === 'allow') {
        const result = functionResult(state, call.within, report.output, limits)
        const isError = result.isError ?? report.isError === true
        close(w, call, result.output, isError, undefined, report.display)
      }
      break
    }
    case 'script_waiting': {
      const script = findCall(state, report.callId)
      if (script?.script && isOpen(script)) scriptItems(w, state, script, report)
      break
    }
    case 'script_started':
      if (findCall(state, report.callId)?.script) {
        w.add({ kind: 'script_started', callId: report.callId })
      }
      break
    case 'call_rejected': {
      const call = findCall(state, report.callId)
      if (call?.permission !== 'unchecked' || call.result !== 'none') break
      if (call.within === undefined) close(w, call, text(report.error), true)
      else rejectCall(w, state, call, report.error, limits)
      break
    }
    case 'script_done': {
      const script = findCall(state, report.callId)
      if (!script?.script) break
      const { value } = report
      const output =
        value === undefined
          ? 'The script ended without returning a value.'
          : typeof value === 'string'
            ? value
            : JSON.stringify(value)
      outcomeItems(w, script, text(output), false, limits)
      break
    }
    case 'script_failed': {
      const script = findCall(state, report.callId)
      if (script?.script && isOpen(script)) failScript(w, state, script, report.message, limits)
      break
    }
    case 'tool_running': {
      const call = findCall(state, report.callId)
      if (call?.permission === 'allow' && !call.running && isOpen(call)) {
        // A script waits for a call of either kind, so the limit of its background calls holds too.
        const limited =
          (call.mode === 'background' || call.within !== undefined) && report.limitMs !== undefined
        w.add({
          kind: 'tool_running',
          callId: call.callId,
          ...(limited
            ? { deadline: new Date(Date.parse(report.at) + (report.limitMs ?? 0)).toISOString() }
            : {}),
        })
      }
      break
    }
    case 'tool_question': {
      const call = findCall(state, report.callId)
      if (call?.permission === 'allow' && !call.asking && isOpen(call)) {
        w.add({
          kind: 'tool_question',
          callId: call.callId,
          question: report.question,
          ...(report.state !== undefined ? { state: report.state } : {}),
        })
      }
      break
    }
    case 'summary':
      w.add({
        kind: 'compacted',
        from: report.from,
        to: report.to,
        summary: report.summary,
        ...(report.usage ? { usage: report.usage } : {}),
      })
      break
  }
  return w.items
}

/** Level chosen with the last message from the person; it holds until the next message. */
function reasoningOf(state: State): ReasoningLevel | undefined {
  const message = state.items.findLast((i) => i.kind === 'message')
  return message?.kind === 'message' ? message.reasoning : undefined
}

/**
 * When an open call fails for lack of an outcome, in milliseconds, or undefined. A running
 * background call has the deadline its tool set; any other call that waits, for a permission
 * decision, an answer to its question or an awaited outcome, has `waitMs` from the start of its
 * wait.
 */
function deadlineOf(call: CallState, limits: Limits): number | undefined {
  const background = call.mode === 'background' && call.result === 'receipt'
  if (call.running && (background || call.deadline !== undefined)) {
    return call.deadline === undefined ? undefined : Date.parse(call.deadline)
  }
  if (limits.waitMs === undefined || call.waitingSince === undefined) return undefined
  return Date.parse(call.waitingSince) + limits.waitMs
}

function waitFor(state: State, limits: Limits): FinalState {
  // A script waits for its calls, and only for them.
  const open = openCalls(state).filter((c) => !c.script)
  const callIds = open.map((c) => c.callId)
  const ends = open.flatMap((c) => {
    const end = deadlineOf(c, limits)
    return end === undefined ? [] : [end]
  })
  if (ends.length === 0) return { type: 'waiting', callIds }
  return { type: 'deadline', at: new Date(Math.min(...ends)).toISOString(), callIds }
}

/**
 * The next thing to do in a conversation. The caller does it, appends the items it leads to, and
 * asks again, until a `finish`. `room` is how many characters of view the model's context holds;
 * a turn that exceeds it with nothing left to summarize ends with `context_exceeded`. `isIdle` says
 * that the input wrote nothing, for example because it was delivered before.
 */
export function next(
  state: State,
  at: string,
  limits: Limits = {},
  room?: number,
  isIdle = false,
): Next {
  const opened = state.opened
  if (!opened) return { type: 'finish', final: { type: 'done' } }
  const w = writer(state, opened.conversationId, at)

  const now = Date.parse(at)
  const cutShort = state.calls.find((c) => isOpen(c) && c.script?.running)
  if (isIdle && cutShort?.script?.running) {
    // Whether that run still goes on cannot be known, so it is left the time to end.
    const end = Date.parse(cutShort.script.running) + RUN_ENDS_MS + scriptLimits(limits).computeMs
    if (now < end) {
      const final = { type: 'deadline', at: new Date(end).toISOString() } as const
      return { type: 'finish', final: { ...final, callIds: [cutShort.callId] } }
    }
  }
  for (const call of openCalls(state)) {
    const end = deadlineOf(call, limits)
    if (end === undefined || end > now) continue
    close(w, call, text('No outcome before the deadline.'), true)
  }
  if (w.items.length > 0) return { type: 'write', items: w.items }

  const unknown = state.calls.find(
    (c) =>
      c.result === 'none' && c.within === undefined && !opened.tools.some((t) => t.name === c.tool),
  )
  if (unknown) {
    const hint =
      opened.toolMode === 'script'
        ? ` Call a function from a script, with ${RUN_SCRIPT_TOOL.name}.`
        : ''
    close(w, unknown, text(`There is no tool named ${unknown.tool}.${hint}`), true)
    return { type: 'write', items: w.items }
  }

  // The run that this call to `send` begins ends before the next step, so this one is of another.
  if (cutShort) {
    failScript(w, state, cutShort, CUT_SHORT, limits)
    return { type: 'write', items: w.items }
  }

  // `say` is the harness's own and asks no permission: what it says is already in the journal.
  const isSay = (c: CallState) => opened.freeText === 'private' && c.tool === SAY_TOOL.name
  const said = state.calls.find(
    (c) =>
      isSay(c) && c.result === 'none' && (c.permission === 'unchecked' || c.permission === 'allow'),
  )
  if (said) {
    const error = said.within === undefined ? undefined : functionErrors(state, said, SAY_TOOL)
    if (error) rejectCall(w, state, said, error, limits)
    else close(w, said, text('Said.'), false)
    return { type: 'write', items: w.items }
  }

  const unchecked = state.calls.find((c) => c.permission === 'unchecked' && c.result === 'none')
  if (unchecked) return { type: 'check_permission', call: unchecked }

  const runnable = state.calls.find(
    (c) =>
      c.permission === 'allow' &&
      !c.running &&
      !c.asking &&
      !c.script &&
      !isSay(c) &&
      (c.mode === 'awaited' ? c.result === 'none' : c.result === 'receipt' && !c.outcome),
  )
  if (runnable) return { type: 'run_tool', call: runnable }

  // The harness's own script asks no permission, so its receipt comes from here.
  const starting = state.calls.find(
    (c) => c.script && c.mode === 'background' && c.result === 'none',
  )
  if (starting) {
    const { callId } = starting
    w.add({ kind: 'tool_result', callId, output: text(RECEIPT_RUNNING), receipt: true })
    return { type: 'write', items: w.items }
  }

  // A script goes on once every call that can run now has run, so that it goes on fewer times.
  const script = state.calls.find((c) => isOpen(c) && c.script?.due)
  if (script) return { type: 'run_script', call: script }

  // A provider must get a result for every call before the model is called again.
  if (state.calls.some((c) => c.result === 'none' && !isBehind(state, c))) {
    return { type: 'finish', final: waitFor(state, limits) }
  }

  if (state.needsAnswer) {
    if (budgetSpent(state, limits)) return { type: 'finish', final: { type: 'call_back' } }
    const range = compactionRange(state.items, limits.compactAbove)
    const view = modelView(state.items)
    if (range) {
      const end = view.findIndex((e) => e.kind !== 'summary' && e.id === range.to)
      return { type: 'summarize', ...range, view: view.slice(0, end + 1) }
    }
    if (room !== undefined && viewSize(view) > room) {
      return { type: 'finish', final: { type: 'context_exceeded' } }
    }
    const reasoning = reasoningOf(state)
    return {
      type: 'call_model',
      view,
      tools: opened.tools,
      ...(reasoning ? { reasoning } : {}),
    }
  }

  if (openCalls(state).length > 0) return { type: 'finish', final: waitFor(state, limits) }
  if (state.failed) return { type: 'finish', final: { type: 'call_back' } }
  return { type: 'finish', final: { type: 'done' } }
}

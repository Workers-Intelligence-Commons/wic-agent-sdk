// The decision logic: from the state of a conversation and what just happened, the items to append
// and the next thing to do. Pure: no clock, no randomness, no I/O.

import { deterministicUuid } from './ids.ts'
import type {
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
import { type CallState, findCall, isOpen, openCalls, type State } from './state.ts'
import {
  CALL_TOOL,
  callMode,
  presentedTools,
  reachedTool,
  SAY_TOOL,
  type ToolSpec,
  withoutBackground,
} from './tools.ts'
import { inputErrors } from './validate.ts'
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
}

export type InputFailure =
  | { _tag: 'UnknownCall'; callId: string }
  | { _tag: 'InvalidInput'; message: string }

/** The items an input appends. An input already in the journal, or no longer relevant, appends none. */
export type Accepted = { items: Item[] } | { failure: InputFailure }

export type AssistantPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text?: string; opaque?: { provider: string; data: unknown } }
  | { type: 'tool_call'; callId: string; tool: string; input: unknown }

/** What the harness learns from the work it did itself during a call to `send`. */
export type Report = (
  | { type: 'permission'; callId: string; answer: PermissionAnswer }
  /** The input of the call does not fit its tool, so its permission is not asked. */
  | { type: 'unfit'; callId: string; error: string }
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

function permissionItems(w: ReturnType<typeof writer>, call: CallState, answer: PermissionAnswer) {
  w.add({ kind: 'permission', callId: call.callId, ...answer })
  if (answer.answer === 'deny') {
    close(w, call, text(`Permission denied: ${answer.reason}`), true)
  } else if (call.mode === 'background' && call.result === 'none') {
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

function budgetSpent(state: State, limits: Limits): boolean {
  return limits.modelCalls !== undefined && state.modelCalls >= limits.modelCalls
}

/**
 * Fails the calls that wait and ends the need for an answer. A background call that already runs
 * keeps running: its outcome may still arrive.
 */
function interruptItems(w: ReturnType<typeof writer>, state: State) {
  const stopped = state.calls.filter((c) => isOpen(c) && !(c.result === 'receipt' && c.running))
  if (stopped.length === 0 && !state.needsAnswer) return
  for (const call of stopped) close(w, call, text('Interrupted.'), true)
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
      outcomeItems(w, call, input.output, input.isError, limits, input.trust)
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

/** The items that the result of the harness's own work appends. */
export function record(state: State, report: Report, limits: Limits = {}): Item[] {
  const w = writer(state, state.opened?.conversationId ?? '', report.at)
  switch (report.type) {
    case 'permission': {
      const call = findCall(state, report.callId)
      if (call?.permission === 'unchecked' && call.result === 'none') {
        permissionItems(w, call, report.answer)
      }
      break
    }
    case 'unfit': {
      const call = findCall(state, report.callId)
      if (call?.permission === 'unchecked' && isOpen(call)) close(w, call, text(report.error), true)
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
      if (call) {
        outcomeItems(w, call, report.output, report.isError, limits, undefined, report.display)
      }
      break
    }
    case 'tool_running': {
      const call = findCall(state, report.callId)
      if (call?.permission === 'allow' && !call.running && isOpen(call)) {
        const limited = call.mode === 'background' && report.limitMs !== undefined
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
  if (call.mode === 'background' && call.result === 'receipt' && call.running) {
    return call.deadline === undefined ? undefined : Date.parse(call.deadline)
  }
  if (limits.waitMs === undefined || call.waitingSince === undefined) return undefined
  return Date.parse(call.waitingSince) + limits.waitMs
}

function waitFor(state: State, limits: Limits): FinalState {
  const open = openCalls(state)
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
 * a turn that exceeds it with nothing left to summarize ends with `context_exceeded`.
 */
export function next(state: State, at: string, limits: Limits = {}, room?: number): Next {
  const opened = state.opened
  if (!opened) return { type: 'finish', final: { type: 'done' } }
  const w = writer(state, opened.conversationId, at)

  const now = Date.parse(at)
  for (const call of openCalls(state)) {
    const end = deadlineOf(call, limits)
    if (end === undefined || end > now) continue
    close(w, call, text('No outcome before the deadline.'), true)
  }
  if (w.items.length > 0) return { type: 'write', items: w.items }

  const unknown = state.calls.find(
    (c) => c.result === 'none' && !opened.tools.some((t) => t.name === c.tool),
  )
  if (unknown) {
    close(w, unknown, text(`There is no tool named ${unknown.tool}.`), true)
    return { type: 'write', items: w.items }
  }

  // `say` is the harness's own and asks no permission: what it says is already in the journal.
  const isSay = (c: CallState) => opened.freeText === 'private' && c.tool === SAY_TOOL.name
  const said = state.calls.find(
    (c) =>
      isSay(c) && c.result === 'none' && (c.permission === 'unchecked' || c.permission === 'allow'),
  )
  if (said) {
    close(w, said, text('Said.'), false)
    return { type: 'write', items: w.items }
  }

  const unchecked = state.calls.find((c) => c.permission === 'unchecked' && c.result === 'none')
  if (unchecked) return { type: 'check_permission', call: unchecked }

  const runnable = state.calls.find(
    (c) =>
      c.permission === 'allow' &&
      !c.running &&
      !c.asking &&
      !isSay(c) &&
      (c.mode === 'awaited' ? c.result === 'none' : c.result === 'receipt' && !c.outcome),
  )
  if (runnable) return { type: 'run_tool', call: runnable }

  // A provider must get a result for every call before the model is called again.
  if (state.calls.some((c) => c.result === 'none')) {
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

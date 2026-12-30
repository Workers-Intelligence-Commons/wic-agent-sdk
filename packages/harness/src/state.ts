// The state of a conversation, a pure function of its journal.

import type { CallMode, Item, ItemOf, PermissionAnswer, Trust } from './journal.ts'

/** Names of the two tools of the script mode. */
export const LIST_FUNCTIONS = 'list_functions'
export const RUN_SCRIPT = 'run_script'

export type CallState = {
  callId: string
  tool: string
  input: unknown
  mode: CallMode
  /** Identifier of the `tool_call` item. */
  itemId: string
  /** `unchecked` until the permissions port answers. */
  permission: 'unchecked' | PermissionAnswer['answer']
  /**
   * Time of the last `pending` answer, `tool_running` or `tool_question` item: a wait starts
   * there.
   */
  waitingSince?: string
  /** When a running background call fails, if its tool set a limit. */
  deadline?: string
  running: boolean
  /** A question the tool asked, still waiting for its answer. */
  asking?: { question: unknown; state?: unknown }
  /** The last question the tool asked and the answer it got, for when the call runs again. */
  answered?: { question: unknown; state?: unknown; answer: unknown }
  /** What the provider has received for the call. */
  result: 'none' | 'receipt' | 'final'
  /** Whether the outcome of a background call has arrived. */
  outcome: boolean
  /** The call of the script that made this one. */
  within?: string
  /** Set on the call of a script. */
  script?: ScriptState
}

export type ScriptState = {
  /** The script has not started, or a result came that it has not received. */
  due: boolean
  /** The time of the input whose run of the script began and has not ended. */
  running?: string
  /** The image of the script when it last waited, and how many results it had received by then. */
  image?: { sha256: string; received: number }
}

export type State = {
  items: Item[]
  opened?: ItemOf<'opened'>
  lastId: string | null
  calls: CallState[]
  /** Whether the last item that counts asks for a model response. */
  needsAnswer: boolean
  /** Model responses since the last message, context that does not wait, agent message or resume. */
  modelCalls: number
  /** The last model call failed, and nothing since asked for a new one. */
  failed: boolean
  /**
   * Trust of what triggered the turn: a message from the person counts as `owner`; context, an
   * agent message and a result or outcome that names its trust bring their own.
   */
  trust: Trust
}

export const emptyState: State = {
  items: [],
  lastId: null,
  calls: [],
  needsAnswer: false,
  modelCalls: 0,
  failed: false,
  trust: 'owner',
}

/** Items a model response is written as; a run of them is one response. */
export const isModelOutput = (item: { kind: string } | undefined) =>
  item?.kind === 'text' || item?.kind === 'reasoning' || item?.kind === 'tool_call'

/** The harness's own tools of the script mode, which have no effect and ask no permission. */
const isOwnTool = (tool: string) => tool === RUN_SCRIPT || tool === LIST_FUNCTIONS

/** A call that has just been made. */
const newCall = (
  call: Pick<CallState, 'callId' | 'tool' | 'input' | 'mode' | 'itemId'>,
): CallState => ({
  ...call,
  permission: 'unchecked',
  running: false,
  result: 'none',
  outcome: false,
})

function updateCall(state: State, callId: string, change: (call: CallState) => CallState): State {
  return { ...state, calls: state.calls.map((c) => (c.callId === callId ? change(c) : c)) }
}

function apply(state: State, item: Item): State {
  const previous = state.items[state.items.length - 1]
  const s: State = { ...state, items: [...state.items, item], lastId: item.id }
  switch (item.kind) {
    case 'opened':
      return { ...s, opened: item }
    case 'message':
    case 'context':
    case 'agent_message': {
      // Context that waits for the next model call starts no turn and leaves its trust alone.
      if (item.kind === 'context' && item.defer) return s
      const trust = item.kind === 'message' ? 'owner' : item.trust
      return { ...s, needsAnswer: true, modelCalls: 0, failed: false, trust }
    }
    case 'resumed':
      return { ...s, needsAnswer: true, modelCalls: 0, failed: false }
    case 'text':
    case 'reasoning':
    case 'tool_call': {
      const counted: State = {
        ...s,
        needsAnswer: false,
        failed: false,
        modelCalls: isModelOutput(previous) ? s.modelCalls : s.modelCalls + 1,
      }
      if (item.kind !== 'tool_call') return counted
      const { callId, tool, input, mode } = item
      const call = newCall({ callId, tool, input, mode, itemId: item.id })
      const own = s.opened?.toolMode === 'script' && isOwnTool(tool)
      return {
        ...counted,
        calls: [
          ...counted.calls,
          {
            ...call,
            ...(own ? { permission: 'allow' } : {}),
            ...(own && tool === RUN_SCRIPT ? { script: { due: true } } : {}),
          },
        ],
      }
    }
    case 'function_call': {
      const { callId, tool, input, within } = item
      const call = newCall({ callId, tool, input, mode: 'awaited', itemId: item.id })
      return { ...s, calls: [...s.calls, { ...call, within }] }
    }
    case 'script_started':
      return updateCall(s, item.callId, (c) =>
        c.script ? { ...c, script: { ...c.script, running: item.at } } : c,
      )
    case 'script_paused': {
      const received = s.calls.filter((c) => c.within === item.callId && c.result === 'final')
      const image =
        item.image === undefined ? {} : { image: { sha256: item.image, received: received.length } }
      return updateCall(s, item.callId, (c) => ({ ...c, script: { due: false, ...image } }))
    }
    case 'permission':
      return updateCall(s, item.callId, (c) => ({
        ...c,
        permission: item.answer,
        ...(item.mode !== undefined ? { mode: item.mode } : {}),
        ...(item.answer === 'pending' ? { waitingSince: item.at } : {}),
      }))
    case 'tool_running':
      return updateCall(s, item.callId, (c) => ({
        ...c,
        running: true,
        waitingSince: item.at,
        ...(item.deadline !== undefined ? { deadline: item.deadline } : {}),
      }))
    case 'tool_question':
      return updateCall(s, item.callId, (c) => ({
        ...c,
        asking: {
          question: item.question,
          ...(item.state !== undefined ? { state: item.state } : {}),
        },
        waitingSince: item.at,
      }))
    case 'tool_answer':
      return updateCall(s, item.callId, ({ asking, ...c }) =>
        asking ? { ...c, answered: { ...asking, answer: item.answer } } : { ...c },
      )
    case 'tool_result': {
      const closed = updateCall({ ...s, trust: item.trust ?? s.trust }, item.callId, (c) => ({
        ...c,
        running: item.receipt === true && c.running,
        result: item.receipt ? 'receipt' : 'final',
      }))
      const within = findCall(s, item.callId)?.within
      if (within === undefined) return { ...closed, needsAnswer: true }
      // The script gets this result, and the model gets that of the script.
      return updateCall(closed, within, (c) => ({ ...c, script: { ...c.script, due: true } }))
    }
    case 'tool_outcome':
      return updateCall(
        { ...s, needsAnswer: true, trust: item.trust ?? s.trust },
        item.callId,
        (c) => ({
          ...c,
          running: false,
          outcome: true,
        }),
      )
    case 'interrupted':
      return { ...s, needsAnswer: false, failed: false }
    case 'model_failed':
      return {
        ...s,
        needsAnswer: false,
        failed: true,
        modelCalls: s.modelCalls + 1,
      }
    case 'compacted':
      return s
  }
}

/** Adds items to a state, as if the journal had held them from the start. */
export function extend(state: State, items: readonly Item[]): State {
  return items.reduce(apply, state)
}

/** The state of a conversation, rebuilt from its journal alone. */
export function replay(items: readonly Item[]): State {
  return extend(emptyState, items)
}

export const findCall = (state: State, callId: string): CallState | undefined =>
  state.calls.find((c) => c.callId === callId)

/** The results a script received or can receive, in order, each with the call it answers. */
export function scriptResults(
  state: State,
  callId: string,
): { index: number; item: ItemOf<'tool_result'> }[] {
  const index = new Map(
    state.calls.filter((c) => c.within === callId).map((c, i) => [c.callId, i] as const),
  )
  return state.items.flatMap((item) => {
    const at = item.kind === 'tool_result' ? index.get(item.callId) : undefined
    return item.kind === 'tool_result' && at !== undefined ? [{ index: at, item }] : []
  })
}

/** The call still keeps something from the model: no result yet, or a background outcome. */
export const isOpen = (call: CallState) =>
  call.result === 'none' || (call.result === 'receipt' && !call.outcome)

/**
 * The call belongs to a script that runs in the background. The model goes on without it, since it
 * already has the receipt of the script.
 */
export const isBehind = (state: State, call: CallState): boolean =>
  call.within !== undefined && findCall(state, call.within)?.mode === 'background'

export function openCalls(state: State): CallState[] {
  return state.calls.filter(isOpen)
}

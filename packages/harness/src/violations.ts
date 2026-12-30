import type { Item } from './journal.ts'
import { isModelOutput } from './state.ts'

/** A broken journal invariant, one kind per tag so that a storage check can tell them apart. */
export type JournalViolation =
  | { _tag: 'DuplicateId'; id: string }
  /** The first item is not `opened`, or an `opened` item comes later. */
  | { _tag: 'MisplacedOpened'; id: string }
  /** A model response came while these calls still had no result. */
  | { _tag: 'ModelBeforeResult'; callIds: string[] }
  | { _tag: 'DuplicateCallId'; callId: string }
  | { _tag: 'ResultWithoutCall'; callId: string }
  | { _tag: 'SeveralResults'; callId: string }
  | { _tag: 'ReceiptForAwaitedCall'; callId: string }
  | { _tag: 'OutcomeWithoutReceipt'; callId: string }
  | { _tag: 'SeveralOutcomes'; callId: string }
  /** A function was called by a script that the journal does not hold, or that had ended. */
  | { _tag: 'FunctionWithoutScript'; callId: string }
  | {
      _tag: 'ItemWithoutCall'
      kind:
        | 'permission'
        | 'tool_running'
        | 'tool_question'
        | 'tool_answer'
        | 'script_started'
        | 'script_paused'
      callId: string
    }

/** Broken journal invariants; an empty list means a valid journal. */
export function journalViolations(items: readonly Item[]): JournalViolation[] {
  const out: JournalViolation[] = []
  const ids = new Set<string>()
  const calls = new Map<
    string,
    { mode: string; result?: boolean; receipt?: boolean; behind?: true }
  >()
  const outcomes = new Set<string>()
  let inResponse = false
  items.forEach((item, index) => {
    if (ids.has(item.id)) out.push({ _tag: 'DuplicateId', id: item.id })
    ids.add(item.id)
    if ((item.kind === 'opened') !== (index === 0)) {
      out.push({ _tag: 'MisplacedOpened', id: item.id })
    }
    const isOutput = isModelOutput(item)
    if (isOutput && !inResponse) {
      const open = [...calls].filter(([, c]) => !c.result && !c.behind).map(([id]) => id)
      if (open.length > 0) out.push({ _tag: 'ModelBeforeResult', callIds: open })
    }
    inResponse = isOutput
    switch (item.kind) {
      case 'tool_call':
        if (calls.has(item.callId)) out.push({ _tag: 'DuplicateCallId', callId: item.callId })
        calls.set(item.callId, { mode: item.mode })
        break
      case 'function_call': {
        const script = calls.get(item.within)
        const behind = script?.receipt === true && !outcomes.has(item.within)
        if (!script || (script.result && !behind))
          out.push({ _tag: 'FunctionWithoutScript', callId: item.callId })
        if (calls.has(item.callId)) out.push({ _tag: 'DuplicateCallId', callId: item.callId })
        // The model goes on without the calls of a script in the background.
        calls.set(item.callId, { mode: 'awaited', ...(behind ? { behind } : {}) })
        break
      }
      case 'tool_result': {
        const call = calls.get(item.callId)
        if (!call) out.push({ _tag: 'ResultWithoutCall', callId: item.callId })
        else if (call.result) out.push({ _tag: 'SeveralResults', callId: item.callId })
        else if (item.receipt && call.mode !== 'background') {
          out.push({ _tag: 'ReceiptForAwaitedCall', callId: item.callId })
        } else calls.set(item.callId, { ...call, result: true, receipt: item.receipt === true })
        break
      }
      case 'tool_outcome': {
        if (!calls.get(item.callId)?.receipt) {
          out.push({ _tag: 'OutcomeWithoutReceipt', callId: item.callId })
        }
        if (outcomes.has(item.callId)) out.push({ _tag: 'SeveralOutcomes', callId: item.callId })
        outcomes.add(item.callId)
        break
      }
      case 'permission': {
        const call = calls.get(item.callId)
        if (!call) out.push({ _tag: 'ItemWithoutCall', kind: item.kind, callId: item.callId })
        else if (item.mode !== undefined) calls.set(item.callId, { ...call, mode: item.mode })
        break
      }
      case 'script_started':
      case 'script_paused':
      case 'tool_running':
      case 'tool_question':
      case 'tool_answer':
        if (!calls.has(item.callId)) {
          out.push({ _tag: 'ItemWithoutCall', kind: item.kind, callId: item.callId })
        }
        break
    }
  })
  return out
}

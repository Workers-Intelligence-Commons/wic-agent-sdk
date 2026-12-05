import type { Item } from './journal.ts'

/** Broken journal invariants, one line each; an empty list means a valid journal. */
export function journalViolations(items: readonly Item[]): string[] {
  const out: string[] = []
  const ids = new Set<string>()
  const calls = new Map<string, { mode: string; result?: boolean; receipt?: boolean }>()
  const outcomes = new Set<string>()
  let inResponse = false
  items.forEach((item, index) => {
    if (ids.has(item.id)) out.push(`duplicate identifier: ${item.id}`)
    ids.add(item.id)
    if ((item.kind === 'opened') !== (index === 0)) {
      out.push(`the journal must open with one opened item: ${item.id}`)
    }
    const isOutput = item.kind === 'text' || item.kind === 'reasoning' || item.kind === 'tool_call'
    if (isOutput && !inResponse) {
      const open = [...calls].filter(([, c]) => !c.result).map(([id]) => id)
      if (open.length > 0) out.push(`model called before the result of: ${open.join(', ')}`)
    }
    inResponse = isOutput
    switch (item.kind) {
      case 'tool_call':
        if (calls.has(item.callId)) out.push(`call identifier used twice: ${item.callId}`)
        calls.set(item.callId, { mode: item.mode })
        break
      case 'tool_result': {
        const call = calls.get(item.callId)
        if (!call) out.push(`result without a call before it: ${item.callId}`)
        else if (call.result) out.push(`several results: ${item.callId}`)
        else if (item.receipt && call.mode !== 'background') {
          out.push(`receipt for an awaited call: ${item.callId}`)
        } else calls.set(item.callId, { ...call, result: true, receipt: item.receipt === true })
        break
      }
      case 'tool_outcome': {
        if (!calls.get(item.callId)?.receipt) out.push(`outcome without a receipt: ${item.callId}`)
        if (outcomes.has(item.callId)) out.push(`several outcomes: ${item.callId}`)
        outcomes.add(item.callId)
        break
      }
      case 'permission':
      case 'tool_running':
        if (!calls.has(item.callId)) out.push(`${item.kind} without a call: ${item.callId}`)
        break
    }
  })
  return out
}

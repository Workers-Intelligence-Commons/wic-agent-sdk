// What the model sees of a journal. Compaction replaces a range with a summary in this view and
// never deletes from the journal.

import type { Item, ItemOf } from './journal.ts'
import { isModelOutput } from './state.ts'

export type Summary = { kind: 'summary'; text: string }

export type ModelItem =
  | ItemOf<'message'>
  | ItemOf<'context'>
  | ItemOf<'agent_message'>
  | ItemOf<'text'>
  | ItemOf<'reasoning'>
  | ItemOf<'tool_call'>
  | ItemOf<'tool_result'>
  | ItemOf<'tool_outcome'>

export type ViewEntry = ModelItem | Summary

// Meta belongs to the application, usage is a record of what a response cost, and the display of a
// result is for the application to show: none of them reaches the model.
function seenByModel<T extends Item>(item: T): T {
  if (!('meta' in item) && !('usage' in item) && !('display' in item)) return item
  const {
    meta: _,
    usage: _usage,
    display: _display,
    ...rest
  } = item as T & { usage?: unknown; display?: unknown }
  return rest as T
}

const isModelItem = (item: Item): item is ModelItem =>
  item.kind === 'message' ||
  item.kind === 'context' ||
  item.kind === 'agent_message' ||
  item.kind === 'text' ||
  item.kind === 'reasoning' ||
  item.kind === 'tool_call' ||
  item.kind === 'tool_result' ||
  item.kind === 'tool_outcome'

/**
 * Items the model sees, in journal order, except that each result follows the response that made
 * its call: providers want results right after the calls, and an input can arrive while an awaited
 * call waits. The model is never called while a call has no result, so this order only ever grows
 * at its end.
 */
export function modelItems(items: readonly Item[]): ModelItem[] {
  const results = new Map(
    items.flatMap((i) => (i.kind === 'tool_result' ? [[i.callId, i] as const] : [])),
  )
  const out: ModelItem[] = []
  let pending: ModelItem[] = []
  let inResponse = false
  for (const item of items) {
    // One response is the run of model items it was written as.
    const isOutput = isModelOutput(item)
    if (inResponse && !isOutput) {
      out.push(...pending)
      pending = []
    }
    inResponse = isOutput
    if (!isModelItem(item) || item.kind === 'tool_result') continue
    if (item.kind === 'tool_call') {
      const result = results.get(item.callId)
      if (result) pending.push(seenByModel(result))
    }
    out.push(seenByModel(item))
  }
  out.push(...pending)
  return out
}

/** The view sent to the model: its items, with each compacted range replaced by its summary. */
export function modelView(items: readonly Item[]): ViewEntry[] {
  const all = modelItems(items)
  const compactions = items.filter((i): i is ItemOf<'compacted'> => i.kind === 'compacted')
  const last = compactions[compactions.length - 1]
  if (!last) return all
  const to = all.findIndex((i) => i.id === last.to)
  if (to < 0) return all
  return [{ kind: 'summary', text: last.summary }, ...all.slice(to + 1)]
}

/** Size, in characters, of what the model reads from a view. */
export function viewSize(view: readonly ViewEntry[]): number {
  let size = 0
  for (const entry of view) {
    switch (entry.kind) {
      case 'summary':
      case 'text':
        size += entry.text.length
        break
      case 'reasoning':
        size += entry.text?.length ?? 0
        break
      case 'tool_call':
        size += JSON.stringify(entry.input ?? null).length
        break
      case 'tool_result':
      case 'tool_outcome':
        for (const p of entry.output) size += p.type === 'text' ? p.text.length : 0
        break
      default:
        for (const p of entry.parts) size += p.type === 'text' ? p.text.length : 0
    }
  }
  return size
}

// Context that waits for the next model call starts no turn.
const opensTurn = (i: ViewEntry) =>
  i.kind === 'message' ||
  (i.kind === 'context' && i.defer !== true) ||
  i.kind === 'agent_message' ||
  i.kind === 'tool_outcome'

/** Asks the model for the summary that replaces a range; it follows the range in the request. */
export const SUMMARY_PROMPT =
  'Summarize the conversation so far for your own later use: what was asked, what was done, what was found, and what is still open. Keep names, numbers and decisions exactly. Answer with the summary as text only, and call no tool.'

/** Moves `end` back so that no call before it has its result at or after it. */
function keepCallsWithResults(entries: readonly ModelItem[], end: number): number {
  let kept = end
  for (let i = 0; i < kept; i++) {
    const entry = entries[i]
    if (entry?.kind !== 'tool_call') continue
    const result = entries.findIndex((r) => r.kind === 'tool_result' && r.callId === entry.callId)
    if (result >= kept) kept = i
  }
  return kept
}

/** Whether `entries[i]` opens a turn or starts a model response, where a range may end before it. */
function startsStep(entries: readonly ModelItem[], i: number): boolean {
  const entry = entries[i]
  if (!entry) return false
  return opensTurn(entry) || (isModelOutput(entry) && !isModelOutput(entries[i - 1]))
}

/** The closest end at or before `end` that splits no response and no call from its result. */
function cutBefore(entries: readonly ModelItem[], end: number): number {
  let cut = Math.max(0, end)
  while (true) {
    let moved = keepCallsWithResults(entries, cut)
    while (moved > 0 && !startsStep(entries, moved)) moved--
    if (moved === cut) return cut
    cut = moved
  }
}

/**
 * Range to summarize when the view exceeds `maxChars`: from the first item after the last summary
 * up to the item before the last input that opened a turn. When that range is empty, because one
 * turn grew alone past the limit through its calls, the range reaches into the turn and stops
 * before its last response, which stays with its results. The range is cut shorter when the summary
 * request, which carries the range, the last summary and the prompt, would itself exceed
 * `maxChars`. A view still too large after one summary gets another on the next step. The range
 * never splits a response, nor a call from its result. Undefined when nothing can be summarized.
 */
export function compactionRange(
  items: readonly Item[],
  maxChars: number | undefined,
): { from: string; to: string } | undefined {
  if (maxChars === undefined) return undefined
  const view = modelView(items)
  if (viewSize(view) <= maxChars) return undefined
  const summary = view.filter((i) => i.kind === 'summary')
  const entries = view.filter((i): i is ModelItem => i.kind !== 'summary')
  let end = cutBefore(entries, entries.findLastIndex(opensTurn))
  if (end <= 0) {
    end = cutBefore(
      entries,
      entries.findLastIndex((_, i) => isModelOutput(entries[i]) && startsStep(entries, i)),
    )
  }
  let size = viewSize(summary) + SUMMARY_PROMPT.length
  for (let i = 0; i < end; i++) {
    size += viewSize([entries[i] as ModelItem])
    if (size > maxChars) {
      // A range that cannot shrink further is better than none.
      const shorter = cutBefore(entries, i)
      if (shorter > 0) end = shorter
      break
    }
  }
  const from = entries[0]
  const to = entries[end - 1]
  if (end <= 0 || !from || !to) return undefined
  return { from: from.id, to: to.id }
}

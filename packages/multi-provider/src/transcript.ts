// What the model reads of a request, in order, without the shape of any provider. Each model API turns
// these entries into its format and keeps the handling of opaque data to itself.

import type { ModelRequest, Part, Trust, ViewEntry } from '@workers-intelligence-commons/harness'

export type TranscriptEntry =
  /** Read as speech addressed to the model: the person, injected context, another agent. */
  | { type: 'user'; parts: Part[] }
  /** Read with the authority of instructions, at its place in the conversation. */
  | { type: 'developer'; parts: Part[] }
  | { type: 'assistant_text'; text: string }
  | { type: 'reasoning'; text?: string; opaque?: { provider: string; data: unknown } }
  | { type: 'tool_call'; callId: string; tool: string; input: unknown }
  | { type: 'tool_result'; callId: string; tool: string; output: Part[]; isError: boolean }

const text = (t: string): Part[] => [{ type: 'text', text: t }]

/**
 * A line put before content that the person did not write themselves, so the model can weigh it.
 * Content from the owner goes in as it is.
 */
function labelled(label: string, trust: Trust, parts: Part[]): Part[] {
  return [...text(`${label} (trust: ${trust}):`), ...parts]
}

/**
 * One view entry as the model reads it. Each entry maps on its own, so a view that only grows at
 * its end gives a transcript that only grows at its end, and the provider's prompt cache holds.
 */
function entryOf(entry: ViewEntry, tools: ReadonlyMap<string, string>): TranscriptEntry[] {
  switch (entry.kind) {
    case 'summary':
      return [
        { type: 'developer', parts: text(`Summary of the conversation so far:\n${entry.text}`) },
      ]
    case 'message':
      return [{ type: 'user', parts: entry.parts }]
    case 'context':
      if (entry.role === 'system') return [{ type: 'developer', parts: entry.parts }]
      return [
        {
          type: 'user',
          parts:
            entry.trust === 'owner' ? entry.parts : labelled('Context', entry.trust, entry.parts),
        },
      ]
    case 'agent_message':
      return [
        {
          type: 'user',
          parts: labelled(`Message from agent ${entry.agent}`, entry.trust, entry.parts),
        },
      ]
    case 'text':
      return entry.text === '' ? [] : [{ type: 'assistant_text', text: entry.text }]
    case 'reasoning':
      return [
        {
          type: 'reasoning',
          ...(entry.text !== undefined ? { text: entry.text } : {}),
          ...(entry.opaque ? { opaque: entry.opaque } : {}),
        },
      ]
    case 'tool_call':
      return [{ type: 'tool_call', callId: entry.callId, tool: entry.tool, input: entry.input }]
    case 'tool_result':
      return [
        {
          type: 'tool_result',
          callId: entry.callId,
          tool: tools.get(entry.callId) ?? '',
          output: entry.output,
          isError: entry.isError === true,
        },
      ]
    case 'tool_outcome': {
      // The call may lie in a compacted range, out of the view.
      const tool = tools.get(entry.callId)
      const status = entry.isError ? 'failed' : 'finished'
      const call = `${entry.callId}${tool ? ` to ${tool}` : ''}`
      return [
        {
          type: 'user',
          parts: [...text(`The background call ${call} ${status}. Its outcome:`), ...entry.output],
        },
      ]
    }
  }
}

/**
 * Follows a response that was stopped before its end. No API takes back reasoning without the
 * provider's own data, such as a signature or encrypted content, so the reasoning that had
 * streamed comes here, as text.
 */
export function stoppedNote(reasoning: readonly string[]): Part[] {
  const note = 'Your reply above was stopped before it ended: it ends where it was stopped.'
  if (reasoning.length === 0) return text(note)
  return text(`${note}\nWhat you had thought until then, unfinished:\n${reasoning.join('\n')}`)
}

/** The entries the model reads for a request, oldest first. */
export function toTranscript(request: Pick<ModelRequest, 'view'>): TranscriptEntry[] {
  const tools = new Map<string, string>()
  const out: TranscriptEntry[] = []
  /** The reasoning of the current response that carries no provider data. */
  let unsigned: string[] = []
  for (const entry of request.view) {
    if (entry.kind === 'tool_call') tools.set(entry.callId, entry.tool)
    if (entry.kind !== 'text' && entry.kind !== 'reasoning' && entry.kind !== 'tool_call') {
      unsigned = []
    }
    if (entry.kind === 'reasoning' && !entry.opaque && entry.text) unsigned.push(entry.text)
    out.push(...entryOf(entry, tools))
    if ((entry.kind === 'text' || entry.kind === 'reasoning') && entry.stopped) {
      out.push({ type: 'developer', parts: stoppedNote(unsigned) })
    }
  }
  return out
}

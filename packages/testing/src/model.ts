// A model port that answers from a script, for tests that need a model without a provider.

import {
  type AssistantPart,
  ModelFailed,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
  type ReasoningLevel,
} from '@workers-intelligence-commons/harness'
import { Stream } from 'effect'

/** A response, or `{ error }` to make the call fail with `ModelFailed`. */
export type ScriptedAnswer = readonly AssistantPart[] | { error: string }

/** Chooses the answer to a request; `n` counts the requests this model received, from 0. */
export type Script = (request: ModelRequest, n: number) => ScriptedAnswer

export type ScriptedModelOptions = {
  contextSize?: number
  reasoningLevels?: readonly ReasoningLevel[]
}

/**
 * A model that answers from a script. Each text or reasoning part streams as two deltas before the
 * part itself, so a consumer that joins deltas is exercised. `requests` keeps every request, in
 * order, so a test can check what the harness sent.
 */
export function scriptedModel(
  script: Script,
  options: ScriptedModelOptions = {},
): ModelPort & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  return {
    requests,
    contextSize: options.contextSize ?? 100_000,
    reasoningLevels: options.reasoningLevels ?? ['off', 'low', 'medium', 'high'],
    stream: (request) =>
      Stream.suspend(() => {
        const answer = script(request, requests.length)
        requests.push(request)
        if (!isParts(answer)) return Stream.fail(new ModelFailed({ message: answer.error }))
        return Stream.fromIterable(answer.flatMap(eventsOf))
      }),
  }
}

const isParts = (answer: ScriptedAnswer): answer is readonly AssistantPart[] =>
  Array.isArray(answer)

function deltas(type: 'text_delta' | 'reasoning_delta', text: string): ModelEvent[] {
  const half = Math.ceil(text.length / 2)
  return [text.slice(0, half), text.slice(half)]
    .filter(Boolean)
    .map((piece) => ({ type, text: piece }))
}

function eventsOf(part: AssistantPart): ModelEvent[] {
  if (part.type === 'text') return [...deltas('text_delta', part.text), { type: 'part', part }]
  if (part.type === 'reasoning' && part.text) {
    return [...deltas('reasoning_delta', part.text), { type: 'part', part }]
  }
  return [{ type: 'part', part }]
}

/** A response made of one text part. */
export const reply = (text: string): AssistantPart[] => [{ type: 'text', text }]

/** A response made of one tool call. */
export const callTool = (callId: string, tool: string, input: unknown = {}): AssistantPart[] => [
  { type: 'tool_call', callId, tool, input },
]

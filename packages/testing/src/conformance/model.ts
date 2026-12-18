// What every model port must hold, played against a fake provider the adapter's author sets up for
// each scenario.

import {
  type AssistantPart,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
  type ModelUsage,
  REASONING_LEVELS,
} from '@workers-intelligence-commons/harness'
import { Effect, Stream } from 'effect'

import { outcome } from './run.ts'
import { check, checkEqual, type ConformanceSuite } from './suite.ts'

/**
 * What the fake provider behind the adapter does with any request:
 * - `text`: answers the text `Hello.`, streamed in any number of pieces, and counts the tokens of
 *   the response as `CONFORMANCE_USAGE`: 12 input tokens, of which 5 read from its cache and 2
 *   written to it, and 3 output tokens; a provider that reports no cache writes counts the same
 *   without the 2 written;
 * - `tool_call`: calls the tool `echo` with the input `{ "text": "hi" }` and the call identifier
 *   `k1`;
 * - `failure`: refuses the request as invalid, as a provider does with HTTP status 400;
 * - `cut_short`: starts the call to `echo` of `tool_call`, then stops at its output token limit
 *   before the call's input is complete;
 * - `endless`: streams text without end, until the request is cancelled.
 */
export type ModelScenario = 'text' | 'tool_call' | 'failure' | 'cut_short' | 'endless'

/**
 * The tokens of the `text` scenario, as the harness counts them: `input` leaves out the 5 tokens
 * read from the cache and the 2 written to it.
 */
export const CONFORMANCE_USAGE: ModelUsage = { input: 5, output: 3, cacheRead: 5, cacheWrite: 2 }

/**
 * The tokens of the `text` scenario for a provider that reports no tokens written to its cache,
 * such as one that caches implicitly: its 12 input tokens hold the 5 read from the cache.
 */
export const CONFORMANCE_USAGE_WITHOUT_WRITES: ModelUsage = {
  input: 7,
  output: 3,
  cacheRead: 5,
  cacheWrite: 0,
}

export type ModelConformanceOptions = {
  /** The provider reports no tokens written to its cache; `text` then counts as described above. */
  reportsCacheWrites?: boolean
}

/** The request every case sends: one message, and the `echo` tool. */
export const conformanceRequest: ModelRequest = {
  conversationId: 'conformance',
  instructions: 'Be brief.',
  tools: [
    {
      name: 'echo',
      description: 'Repeats its input.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      modes: ['awaited'],
    },
  ],
  view: [
    {
      id: 'm1',
      at: '2026-01-01T00:00:00.000Z',
      kind: 'message',
      parts: [{ type: 'text', text: 'Hello' }],
    },
  ],
  toolSearch: false,
}

/** How long the `endless` case waits for the stream to stop once it has what it needs. */
const STOP_WITHIN_MS = 5000

const collect = (model: ModelPort) => outcome(Stream.runCollect(model.stream(conformanceRequest)))

/** The stream's outcome, with the events it sent before it ended or failed. */
async function collectAll(model: ModelPort) {
  const events: ModelEvent[] = []
  const result = await outcome(
    Stream.runForEach(model.stream(conformanceRequest), (event) =>
      Effect.sync(() => void events.push(event)),
    ),
  )
  return { result, events }
}

const partsOf = (events: readonly ModelEvent[]): AssistantPart[] =>
  events.flatMap((e) => (e.type === 'part' ? [e.part] : []))

export function modelConformance(
  name: string,
  make: (scenario: ModelScenario) => ModelPort,
  options: ModelConformanceOptions = {},
): ConformanceSuite {
  const expectedUsage =
    options.reportsCacheWrites === false ? CONFORMANCE_USAGE_WITHOUT_WRITES : CONFORMANCE_USAGE
  return {
    name: `model conformance: ${name}`,
    cases: [
      {
        name: 'states a context size and the reasoning levels it accepts',
        run: async () => {
          const model = make('text')
          check(
            Number.isInteger(model.contextSize) && model.contextSize > 0,
            `the context size must be a positive integer: ${model.contextSize}`,
          )
          const levels = model.reasoningLevels
          check(
            levels.every((l) => REASONING_LEVELS.includes(l)),
            `unknown reasoning level in ${JSON.stringify(levels)}`,
          )
          checkEqual(new Set(levels).size, levels.length, 'each reasoning level appears once')
        },
      },
      {
        name: 'streams the text in deltas, then sends it whole as a part',
        run: async () => {
          const result = await collect(make('text'))
          check(result.ok, `the stream failed: ${JSON.stringify(result)}`)
          const events = [...result.value]
          const deltas = events.flatMap((e) => (e.type === 'text_delta' ? [e.text] : []))
          const parts = partsOf(events)
          const text = parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('')
          checkEqual(text, 'Hello.', 'the text parts hold the whole answer')
          if (deltas.length > 0) checkEqual(deltas.join(''), text, 'the deltas join into the text')
          checkEqual(
            parts.filter((p) => p.type === 'tool_call'),
            [],
            'a text answer holds no tool call',
          )
          const lastDelta = events.findLastIndex((e) => e.type === 'text_delta')
          const firstText = events.findIndex((e) => e.type === 'part' && e.part.type === 'text')
          check(lastDelta < firstText, 'a text part comes once its deltas are sent')
        },
      },
      {
        name: 'reports the tokens of its response once',
        run: async () => {
          const result = await collect(make('text'))
          check(result.ok, `the stream failed: ${JSON.stringify(result)}`)
          const usages = [...result.value].flatMap((e) => (e.type === 'usage' ? [e.usage] : []))
          checkEqual(usages, [expectedUsage], 'one usage event with the provider’s counts')
        },
      },
      {
        name: 'returns a tool call with its identifier, its tool and its input',
        run: async () => {
          const result = await collect(make('tool_call'))
          check(result.ok, `the stream failed: ${JSON.stringify(result)}`)
          checkEqual(
            partsOf([...result.value]).filter((p) => p.type === 'tool_call'),
            [{ type: 'tool_call', callId: 'k1', tool: 'echo', input: { text: 'hi' } }],
            'one tool call',
          )
        },
      },
      {
        name: 'fails with ModelFailed when the provider refuses',
        run: async () => {
          const result = await collect(make('failure'))
          check(
            !result.ok && result.failure._tag === 'ModelFailed',
            `expected a ModelFailed failure: ${JSON.stringify(result)}`,
          )
          check(
            !result.ok && result.failure._tag === 'ModelFailed' && !result.failure.retryable,
            'an invalid request is not retryable',
          )
        },
      },
      {
        name: 'fails with ModelCutShort at the output limit, and sends no truncated call',
        run: async () => {
          const { result, events } = await collectAll(make('cut_short'))
          check(
            !result.ok &&
              result.failure._tag === 'ModelCutShort' &&
              result.failure.reason === 'output_limit',
            `expected a ModelCutShort failure for the output limit: ${JSON.stringify(result)}`,
          )
          checkEqual(
            partsOf(events).filter((p) => p.type === 'tool_call'),
            [],
            'no tool call',
          )
        },
      },
      {
        name: 'stops when the work no longer wants the stream',
        run: async () => {
          const stream = make('endless').stream(conformanceRequest)
          const taken = await outcome(
            Stream.runCollect(Stream.take(stream, 2)).pipe(Effect.timeoutOption(STOP_WITHIN_MS)),
          )
          check(taken.ok, `the stream failed: ${JSON.stringify(taken)}`)
          check(taken.value._tag === 'Some', `the stream did not stop within ${STOP_WITHIN_MS} ms`)
        },
      },
    ],
  }
}

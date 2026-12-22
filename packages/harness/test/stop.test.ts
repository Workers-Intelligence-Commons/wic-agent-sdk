// `send`'s `stop` signal, through the public entry points, with a model that streams part of a
// response and then stays silent. What each API sends of a stopped response is checked in
// `multi-provider`.

import { describe, expect, test } from 'bun:test'
import { Effect, Stream } from 'effect'

import {
  createHarness,
  type HarnessEvent,
  type Input,
  type Item,
  memoryJournal,
  type ModelEvent,
  type ModelRequest,
  permissionsFromPromise,
  type SendFailed,
  toolsFromPromise,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'

const echo: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  modes: ['awaited'],
}

const message = (text: string, at: string): Input => ({
  type: 'message',
  parts: [{ type: 'text', text }],
  at,
})

/**
 * A harness whose model answers each request with the next list of events; a list that ends
 * without `whole` stays silent after its last event, as a provider still writing does. The tool
 * waits until its run is aborted.
 */
function world(answers: { events: ModelEvent[]; whole?: true }[]) {
  const journal = memoryJournal()
  const requests: ModelRequest[] = []
  const aborted: string[] = []
  const harness = createHarness({
    model: {
      contextSize: 100_000,
      reasoningLevels: ['off'],
      stream: (request) =>
        Stream.suspend(() => {
          const answer = answers[requests.length]
          requests.push(request)
          const events = Stream.fromIterable(answer?.events ?? [])
          return answer?.whole ? events : Stream.concat(events, Stream.never)
        }),
    },
    tools: toolsFromPromise({
      list: () => [echo],
      run: (request, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted.push(request.callId)
            resolve({ type: 'done', output: [] })
          })
        }),
    }),
    permissions: permissionsFromPromise({
      check: () => ({ answer: 'allow', decidedBy: 'test' }),
    }),
    journal,
  })
  return { harness, journal, requests, aborted }
}

/** Reads every event of a call, aborting `stop` at the first event `when` accepts. */
async function readAll(
  events: AsyncIterable<HarnessEvent | SendFailed>,
  stop: AbortController,
  when: (event: HarnessEvent | SendFailed) => boolean,
) {
  const read: (HarnessEvent | SendFailed)[] = []
  for await (const event of events) {
    read.push(event)
    if (when(event)) stop.abort()
  }
  return read
}

const replyOf = (items: Item[]): Item[] =>
  items.filter((i) => i.kind === 'text' || i.kind === 'reasoning' || i.kind === 'tool_call')

describe('stopping a call to send', () => {
  test('keeps the whole parts of the response and the text streamed after them', async () => {
    const opaque = { provider: 'p', data: { signature: 'S' } }
    const { harness, journal, requests } = world([
      {
        events: [
          { type: 'reasoning_delta', text: 'Plan' },
          { type: 'part', part: { type: 'reasoning', text: 'Plan', opaque } },
          { type: 'text_delta', text: 'Sure, ' },
          { type: 'text_delta', text: 'the answ' },
        ],
      },
      { events: [{ type: 'part', part: { type: 'text', text: 'ok' } }], whole: true },
    ])
    const stop = new AbortController()
    const events = await readAll(
      harness.send('c1', message('Hi', '2026-05-01T10:00:00.000Z'), { stop: stop.signal }),
      stop,
      (e) => e.type === 'text_delta' && e.text === 'the answ',
    )
    expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(replyOf(journal.items('c1'))).toEqual([
      expect.objectContaining({ kind: 'reasoning', text: 'Plan', opaque }) as Item,
      expect.objectContaining({ kind: 'text', text: 'Sure, the answ', stopped: true }) as Item,
    ])
    expect(replyOf(journal.items('c1'))[0]).not.toHaveProperty('stopped')

    for await (const _ of harness.send('c1', message('Go on', '2026-05-01T10:00:01.000Z'))) {
      // Only the request matters.
    }
    const view = requests[1]?.view ?? []
    expect(view.map((e) => e.kind)).toEqual(['message', 'reasoning', 'text', 'message'])
    expect(view[2]).toEqual(
      expect.objectContaining({ kind: 'text', text: 'Sure, the answ', stopped: true }),
    )
  })

  test('the Effect entry point keeps the stopped response too', async () => {
    const { harness, journal } = world([{ events: [{ type: 'text_delta', text: 'Hel' }] }])
    const stop = new AbortController()
    const final = await Effect.runPromise(
      harness.effect
        .send('c1', message('Hi', '2026-05-01T10:00:00.000Z'), { stop: stop.signal })
        .pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === 'text_delta') stop.abort()
            }),
          ),
          Stream.runLast,
        ),
    )
    expect(final).toEqual(
      expect.objectContaining({ value: { type: 'final', final: { type: 'done' } } }),
    )
    expect(replyOf(journal.items('c1'))).toEqual([
      expect.objectContaining({ kind: 'text', text: 'Hel', stopped: true }) as Item,
    ])
  })

  test('stops a running tool, and its call fails as on an interrupt', async () => {
    const { harness, journal, aborted } = world([
      {
        events: [
          { type: 'part', part: { type: 'text', text: 'Looking.' } },
          { type: 'part', part: { type: 'tool_call', callId: 'k1', tool: 'echo', input: {} } },
        ],
        whole: true,
      },
    ])
    const stop = new AbortController()
    const events = await readAll(
      harness.send('c1', message('Hi', '2026-05-01T10:00:00.000Z'), { stop: stop.signal }),
      stop,
      (e) => e.type === 'item' && e.item.kind === 'permission',
    )
    expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(aborted).toEqual(['k1'])
    const items = journal.items('c1')
    // The response had ended: it is written as it came, without `stopped`.
    expect(items.some((i) => 'stopped' in i)).toBe(false)
    expect(items.slice(-2)).toEqual([
      expect.objectContaining({
        kind: 'tool_result',
        callId: 'k1',
        output: [{ type: 'text', text: 'Interrupted.' }],
        isError: true,
      }) as Item,
      expect.objectContaining({ kind: 'interrupted' }) as Item,
    ])
  })

  test('a stop given before the call starts writes the input, then the interruption', async () => {
    const { harness, journal, requests } = world([])
    const stop = new AbortController()
    stop.abort()
    const events = await readAll(
      harness.send('c1', message('Hi', '2026-05-01T10:00:00.000Z'), { stop: stop.signal }),
      stop,
      () => false,
    )
    expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
    expect(requests).toEqual([])
    expect(journal.items('c1').map((i) => i.kind)).toEqual(['opened', 'message', 'interrupted'])
  })
})

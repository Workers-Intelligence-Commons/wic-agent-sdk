// What the tests share: a fake `fetch` that records what it is sent, and the outcome of a stream.

import { Effect, Exit, Stream } from 'effect'

import type { ModelPort, ModelRequest } from '@workers-intelligence-commons/harness'

export type Call = { url: string; init: RequestInit }

/** A fetch that answers each call with the next response of `answers`. */
export function fakeFetch(answers: (() => Response | Promise<Response>)[]) {
  const calls: Call[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const answer = answers[calls.length - 1]
    if (!answer) throw new Error('no answer left')
    return answer()
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

/** The headers of a call, whatever form they were given in. */
export const headersOf = (call: Call) => new Headers(call.init.headers)

export const bodyOf = (call: Call) =>
  JSON.parse(call.init.body as string) as Record<string, unknown>

export const request: ModelRequest = {
  conversationId: 'c1',
  instructions: 'Be brief.',
  tools: [],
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

export const run = (port: ModelPort, r: ModelRequest = request) =>
  Effect.runPromise(Effect.exit(Stream.runCollect(port.stream(r))))

/** Every event the stream sent, and how it ended. */
export async function runAll(port: ModelPort, r: ModelRequest = request) {
  const events: unknown[] = []
  const exit = await Effect.runPromiseExit(
    Stream.runForEach(port.stream(r), (e) => Effect.sync(() => void events.push(e))),
  )
  return { events, exit }
}

export const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  const error = exit.cause.reasons.find((r) => r._tag === 'Fail')
  return error && 'error' in error ? error.error : undefined
}

export const valueOf = <A>(exit: Exit.Exit<A, unknown>): A => {
  if (!Exit.isSuccess(exit)) throw new Error(`expected a success: ${String(exit.cause)}`)
  return exit.value
}

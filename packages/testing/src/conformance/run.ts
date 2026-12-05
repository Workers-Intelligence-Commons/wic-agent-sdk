// Running ports and the harness from a suite, with every outcome as a value.

import {
  createHarness,
  type HarnessEvent,
  type HarnessOptions,
  type Input,
  type Item,
  type SendFailed,
} from '@workers-intelligence-commons/harness'
import { Effect } from 'effect'

export type Outcome<A, E> = { ok: true; value: A } | { ok: false; failure: E }

/** Runs an effect; a failure comes back as a value, and a defect rejects, failing the case. */
export const outcome = <A, E>(effect: Effect.Effect<A, E>): Promise<Outcome<A, E>> =>
  Effect.runPromise(
    Effect.match(effect, {
      onFailure: (failure): Outcome<A, E> => ({ ok: false, failure }),
      onSuccess: (value): Outcome<A, E> => ({ ok: true, value }),
    }),
  )

/** Sends one input through the promise entry point and collects its events. */
export async function sendAll(
  options: HarnessOptions,
  conversationId: string,
  input: Input,
): Promise<{
  events: (HarnessEvent | SendFailed)[]
  items: Item[]
  last?: HarnessEvent | SendFailed
}> {
  const events: (HarnessEvent | SendFailed)[] = []
  for await (const event of createHarness(options).send(conversationId, input)) events.push(event)
  const items = events.flatMap((e) => (e.type === 'item' ? [e.item] : []))
  const last = events.at(-1)
  return { events, items, ...(last ? { last } : {}) }
}

// What every journal port must hold: conditional appends, reads in order, and enough fidelity that
// the harness rebuilds the same state from what it stored.

import {
  createHarness,
  type Item,
  type JournalPort,
  journalViolations,
  replay,
} from '@workers-intelligence-commons/harness'
import { Effect } from 'effect'

import { fakePermissions } from '../permissions.ts'
import { callTool, reply, scriptedModel } from '../model.ts'
import { fakeTools } from '../tools.ts'
import { outcome, sendAll } from './run.ts'
import { check, checkEqual, type ConformanceSuite, times } from './suite.ts'

const at = '2026-01-01T00:00:00.000Z'

/** Hand-made items: the journal stores them without reading them, so they need not form a real turn. */
const items: Item[] = [
  {
    id: 'i1',
    at,
    kind: 'opened',
    conversationId: 'c1',
    freeText: 'direct',
    toolMode: 'fixed',
    instructions: '',
    tools: [{ name: 'echo', description: 'Repeats.', inputSchema: true, modes: ['awaited'] }],
    specs: [],
  },
  {
    id: 'i2',
    at,
    kind: 'message',
    parts: [
      { type: 'text', text: 'Hello, “world” \u{1F600}\n' },
      { type: 'file', uri: 'https://example.org/a.png', mediaType: 'image/png', sha256: 'ab' },
    ],
    reasoning: 'high',
    meta: { client: 'web', nested: { list: [1, null, 'x'] } },
  },
  {
    id: 'i3',
    at,
    kind: 'reasoning',
    opaque: { provider: 'p', data: { signature: 'sig', blocks: [{ a: 1 }] } },
  },
  {
    id: 'i4',
    at,
    kind: 'tool_call',
    callId: 'k1',
    tool: 'echo',
    input: { text: 'hi' },
    mode: 'awaited',
  },
]

const isConflict = (failure: { _tag: string }) => failure._tag === 'JournalConflict'

/** `make` gives a fresh, empty journal for each case. */
export function journalConformance(
  name: string,
  make: () => JournalPort | Promise<JournalPort>,
): ConformanceSuite {
  return {
    name: `journal conformance: ${name}`,
    cases: [
      {
        name: 'reads an unknown conversation as empty',
        run: async () => {
          const journal = await make()
          checkEqual(await outcome(journal.read('nobody')), { ok: true, value: [] }, 'read')
        },
      },
      {
        name: 'gives back what it was given, in order, across appends',
        run: async () => {
          const journal = await make()
          const first = await outcome(journal.append('c1', null, items.slice(0, 2)))
          check(first.ok, `the first append failed: ${JSON.stringify(first)}`)
          const second = await outcome(journal.append('c1', 'i2', items.slice(2)))
          check(second.ok, `the second append failed: ${JSON.stringify(second)}`)
          checkEqual(await outcome(journal.read('c1')), { ok: true, value: items }, 'read')
        },
      },
      {
        name: 'refuses a write whose expected last item is not the last one, and writes nothing',
        run: async () => {
          const journal = await make()
          const onEmpty = await outcome(journal.append('c1', 'i9', items.slice(0, 1)))
          check(
            !onEmpty.ok && isConflict(onEmpty.failure),
            `appending to an empty conversation after i9 must conflict: ${JSON.stringify(onEmpty)}`,
          )
          await Effect.runPromise(journal.append('c1', null, items.slice(0, 2)))
          for (const expectedLast of [null, 'i1', 'i9']) {
            const stale = await outcome(journal.append('c1', expectedLast, items.slice(2)))
            check(
              !stale.ok && isConflict(stale.failure),
              `appending after ${String(expectedLast)} must conflict: ${JSON.stringify(stale)}`,
            )
            if (!stale.ok) {
              checkEqual(
                { ...stale.failure },
                { _tag: 'JournalConflict', conversationId: 'c1', expectedLast },
                'the conflict names the conversation and the expected last item',
              )
            }
          }
          checkEqual(
            await outcome(journal.read('c1')),
            { ok: true, value: items.slice(0, 2) },
            'a refused write leaves the conversation as it was',
          )
        },
      },
      {
        name: 'accepts only one of two writes that expect the same last item',
        run: async () => {
          const journal = await make()
          await Effect.runPromise(journal.append('c1', null, items.slice(0, 2)))
          const a = { ...items[2], id: 'a3' } as Item
          const b = { ...items[2], id: 'b3' } as Item
          const results = await Promise.all([
            outcome(journal.append('c1', 'i2', [a])),
            outcome(journal.append('c1', 'i2', [b])),
          ])
          const won = results.filter((r) => r.ok)
          check(won.length === 1, `exactly one write must win: ${JSON.stringify(results)}`)
          const lost = results.find((r) => !r.ok)
          check(lost !== undefined && !lost.ok && isConflict(lost.failure), 'the other conflicts')
          const read = await outcome(journal.read('c1'))
          check(read.ok, 'read')
          checkEqual(read.value.length, 3, 'one item was added')
          check(['a3', 'b3'].includes(read.value[2]?.id ?? ''), 'the added item is the winner')
        },
      },
      {
        name: 'changes the metadata of one item, and nothing else',
        run: async () => {
          const journal = await make()
          await Effect.runPromise(journal.append('c1', null, items.slice(0, 2)))
          const set = await outcome(journal.setMeta('c1', 'i1', { pinned: true }))
          check(set.ok, `setting the metadata failed: ${JSON.stringify(set)}`)
          const cleared = await outcome(journal.setMeta('c1', 'i2', undefined))
          check(cleared.ok, `removing the metadata failed: ${JSON.stringify(cleared)}`)
          const { meta: _, ...second } = items[1] as Item
          checkEqual(
            await outcome(journal.read('c1')),
            { ok: true, value: [{ ...items[0], meta: { pinned: true } }, second] },
            'read',
          )
          const appended = await outcome(journal.append('c1', 'i2', items.slice(2)))
          check(appended.ok, 'the last item is still the last one')
          const unknown = await outcome(journal.setMeta('c1', 'nope', {}))
          check(
            !unknown.ok && unknown.failure._tag === 'JournalFailed',
            `an unknown item fails with JournalFailed: ${JSON.stringify(unknown)}`,
          )
        },
      },
      {
        name: 'keeps conversations apart',
        run: async () => {
          const journal = await make()
          await Effect.runPromise(journal.append('c1', null, items.slice(0, 1)))
          await Effect.runPromise(journal.append('c2', null, items.slice(0, 2)))
          checkEqual(
            await outcome(journal.read('c1')),
            { ok: true, value: items.slice(0, 1) },
            'c1',
          )
          checkEqual(
            await outcome(journal.read('c2')),
            { ok: true, value: items.slice(0, 2) },
            'c2',
          )
        },
      },
      {
        name: 'holds everything the harness needs: a new harness replays and continues the conversation',
        run: async () => {
          const journal = await make()
          const next = times()
          // Each turn calls the tool once, under a new call identifier, then answers.
          const model = scriptedModel((request, n) =>
            n % 2 === 0
              ? callTool(`k${n}`, 'echo', { text: 'hi' })
              : reply(`reply ${request.view.length}`),
          )
          const options = () => ({
            model,
            tools: fakeTools(),
            permissions: fakePermissions(),
            journal,
          })
          const message = (text: string) => ({
            type: 'message' as const,
            parts: [{ type: 'text' as const, text }],
            at: next(),
          })
          const first = await sendAll(options(), 'c1', message('Hello'))
          checkEqual(first.last, { type: 'final', final: { type: 'done' } }, 'the first turn ends')
          const second = await sendAll(options(), 'c1', message('Again'))
          checkEqual(
            second.last,
            { type: 'final', final: { type: 'done' } },
            'the second turn ends',
          )
          const written = [...first.items, ...second.items]
          const read = await outcome(journal.read('c1'))
          checkEqual(read, { ok: true, value: written }, 'the journal holds every item written')
          if (read.ok) checkEqual(journalViolations(read.value), [], 'a valid journal')
          checkEqual(
            await createHarness(options()).replay('c1'),
            replay(written),
            'the harness rebuilds from the journal the state the writes led to',
          )
        },
      },
    ],
  }
}

import { expect, test } from 'bun:test'

import type { Item } from '../src/journal.ts'
import { journalViolations } from '../src/violations.ts'

const at = '2026-01-01T00:00:00.000Z'
const opened: Item = {
  id: 'o',
  at,
  kind: 'opened',
  conversationId: 'c',
  freeText: 'direct',
  toolMode: 'fixed',
  instructions: '',
  tools: [],
  specs: [],
}
const call: Item = {
  id: 'k',
  at,
  kind: 'tool_call',
  callId: 'k1',
  tool: 't',
  input: {},
  mode: 'awaited',
}

test('a model response after a call without a result breaks the provider rule', () => {
  const journal: Item[] = [
    opened,
    call,
    { id: 'm', at, kind: 'message', parts: [] },
    { id: 'r', at, kind: 'text', text: 'too early' },
  ]
  expect(journalViolations(journal)).toEqual([{ _tag: 'ModelBeforeResult', callIds: ['k1'] }])
})

test('an outcome needs the receipt of a background call', () => {
  const journal: Item[] = [
    opened,
    call,
    { id: 'r', at, kind: 'tool_result', callId: 'k1', output: [] },
    { id: 'x', at, kind: 'tool_outcome', callId: 'k1', output: [] },
  ]
  expect(journalViolations(journal)).toEqual([{ _tag: 'OutcomeWithoutReceipt', callId: 'k1' }])
})

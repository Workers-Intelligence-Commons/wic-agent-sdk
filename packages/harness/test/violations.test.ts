import { expect, test } from 'bun:test'

import type { Item } from '../src/journal.ts'
import { type JournalViolation, journalViolations } from '../src/violations.ts'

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

const background: Item = { ...call, id: 'kb', callId: 'b1', mode: 'background' }
const result = (id: string, callId: string, receipt?: boolean): Item => ({
  id,
  at,
  kind: 'tool_result',
  callId,
  output: [],
  ...(receipt ? { receipt } : {}),
})

test.each<[string, Item[], JournalViolation]>([
  ['DuplicateId', [opened, call, { ...result('k', 'k1') }], { _tag: 'DuplicateId', id: 'k' }],
  ['MisplacedOpened', [call, result('r', 'k1')], { _tag: 'MisplacedOpened', id: 'k' }],
  [
    'MisplacedOpened, later',
    [opened, { ...opened, id: 'o2' }],
    { _tag: 'MisplacedOpened', id: 'o2' },
  ],
  [
    'DuplicateCallId',
    [opened, call, result('r', 'k1'), { ...call, id: 'k2' }, result('r2', 'k1')],
    { _tag: 'DuplicateCallId', callId: 'k1' },
  ],
  ['ResultWithoutCall', [opened, result('r', 'zz')], { _tag: 'ResultWithoutCall', callId: 'zz' }],
  [
    'SeveralResults',
    [opened, call, result('r', 'k1'), result('r2', 'k1')],
    { _tag: 'SeveralResults', callId: 'k1' },
  ],
  [
    'ReceiptForAwaitedCall',
    [opened, call, result('r', 'k1', true)],
    { _tag: 'ReceiptForAwaitedCall', callId: 'k1' },
  ],
  [
    'SeveralOutcomes',
    [
      opened,
      background,
      result('r', 'b1', true),
      { id: 'x1', at, kind: 'tool_outcome', callId: 'b1', output: [] },
      { id: 'x2', at, kind: 'tool_outcome', callId: 'b1', output: [] },
    ],
    { _tag: 'SeveralOutcomes', callId: 'b1' },
  ],
  [
    'ItemWithoutCall',
    [opened, { id: 'p', at, kind: 'permission', callId: 'zz', answer: 'allow', decidedBy: 'x' }],
    { _tag: 'ItemWithoutCall', kind: 'permission', callId: 'zz' },
  ],
  [
    'ItemWithoutCall, running',
    [opened, { id: 'g', at, kind: 'tool_running', callId: 'zz' }],
    { _tag: 'ItemWithoutCall', kind: 'tool_running', callId: 'zz' },
  ],
])('%s is found', (_, journal, violation) => {
  expect(journalViolations(journal)).toEqual([violation])
})

test('a valid journal has no violation', () => {
  expect(
    journalViolations([
      opened,
      call,
      result('r', 'k1'),
      background,
      result('rb', 'b1', true),
      { id: 'x', at, kind: 'tool_outcome', callId: 'b1', output: [] },
    ]),
  ).toEqual([])
})

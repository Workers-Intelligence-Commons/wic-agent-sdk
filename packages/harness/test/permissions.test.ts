import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import type { PermissionRequest } from '@workers-intelligence-commons/harness'
import {
  decidePermission,
  type PermissionRule,
  rulesPermissions,
} from '@workers-intelligence-commons/harness/permissions'

const call = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
  conversationId: 'c1',
  callId: 'k1',
  tool: 'notion__search',
  input: { query: 'tax', options: { limit: 5, deep: true } },
  mode: 'awaited',
  annotations: { readOnlyHint: true, openWorldHint: true },
  meta: { origin: 'mcp', server: 'notion' },
  trust: 'owner',
  at: '2026-01-01T00:00:00.000Z',
  ...over,
})
const decide = (rules: PermissionRule[], request = call()) =>
  decidePermission({ rules, otherwise: { answer: 'pending' } }, request)

const allowIf = (rule: Omit<PermissionRule, 'answer'>) =>
  decide([{ ...rule, answer: 'allow' }]).answer

describe('rules', () => {
  test('the first rule that matches answers, and names itself as who decided', () => {
    const rules: PermissionRule[] = [
      {
        tool: 'notion__*',
        trust: 'untrusted',
        answer: 'deny',
        reason: 'untrusted input',
        name: 'guard',
      },
      { tool: ['other', 'notion__*'], answer: 'allow', name: 'notion' },
      { answer: 'deny', reason: 'never reached' },
    ]
    expect(decide(rules)).toEqual({ answer: 'allow', decidedBy: 'notion' })
    expect(decide(rules, call({ trust: 'untrusted' }))).toEqual({
      answer: 'deny',
      reason: 'untrusted input',
      decidedBy: 'guard',
    })
  })

  test('matches annotations, metadata, input, conversation and mode', () => {
    expect(allowIf({ annotations: { readOnlyHint: true } })).toBe('allow')
    expect(allowIf({ annotations: { destructiveHint: false } })).toBe('pending')
    expect(allowIf({ meta: { origin: 'mcp' } })).toBe('allow')
    expect(allowIf({ meta: { origin: 'plain' } })).toBe('pending')
    expect(allowIf({ input: { options: { limit: 5 } } })).toBe('allow')
    expect(allowIf({ input: { options: { limit: 6 } } })).toBe('pending')
    expect(allowIf({ conversation: ['c2', 'c1'] })).toBe('allow')
    expect(allowIf({ conversation: 'c2' })).toBe('pending')
    expect(allowIf({ mode: 'background' })).toBe('pending')
    expect(allowIf({ tool: 'notion' })).toBe('pending')
    expect(allowIf({ tool: 'notion.*' })).toBe('pending')
  })

  test('falls back on `otherwise`, and the port answers like the function', async () => {
    const options = { rules: [], otherwise: { answer: 'deny' as const, reason: 'no rule' } }
    expect(await Effect.runPromise(rulesPermissions(options).check(call()))).toEqual({
      answer: 'deny',
      reason: 'no rule',
      decidedBy: 'rules',
    })
    expect(decide([])).toEqual({ answer: 'pending', decidedBy: 'rules' })
  })
})

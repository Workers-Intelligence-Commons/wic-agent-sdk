// What every permissions port must hold: one of three answers, the reason of a denial, its known
// failure, and answers the harness acts on.

import {
  type InputBody,
  type PermissionRequest,
  type PermissionsPort,
  memoryJournal,
} from '@workers-intelligence-commons/harness'

import { callTool, reply, scriptedModel } from '../model.ts'
import { echoTool, fakeTools } from '../tools.ts'
import { outcome, sendAll } from './run.ts'
import { check, checkEqual, type ConformanceCase, type ConformanceSuite } from './suite.ts'

/**
 * The answer the port is set up to give the call of `conformancePermissionRequest`, or `failure`
 * for a port that cannot answer, such as a store that is unreachable.
 */
export type PermissionScenario = 'allow' | 'deny' | 'pending' | 'failure'

/** The call every case asks about: `echo`, awaited, from a message of the owner. */
export const conformancePermissionRequest: PermissionRequest = {
  conversationId: 'c1',
  callId: 'k1',
  tool: 'echo',
  input: { text: 'hi' },
  mode: 'awaited',
  annotations: { readOnlyHint: true },
  meta: {},
  trust: 'owner',
  at: '2026-01-01T00:00:01.000Z',
}

export type PermissionsConformanceOptions = {
  /** The scenarios the port can be set up for. Default `allow`, `deny` and `pending`. */
  scenarios?: readonly PermissionScenario[]
}

const hello: InputBody = { type: 'message', parts: [{ type: 'text', text: 'Hello' }] }

export function permissionsConformance(
  name: string,
  make: (scenario: PermissionScenario) => PermissionsPort,
  options: PermissionsConformanceOptions = {},
): ConformanceSuite {
  const scenarios = options.scenarios ?? ['allow', 'deny', 'pending']
  return {
    name: `permissions conformance: ${name}`,
    cases: scenarios.flatMap((s) => [answerCase(s, make), harnessCase(s, make)]),
  }
}

function answerCase(
  scenario: PermissionScenario,
  make: (scenario: PermissionScenario) => PermissionsPort,
): ConformanceCase {
  return {
    name: `${scenario}: answers the port itself`,
    run: async () => {
      const result = await outcome(make(scenario).check(conformancePermissionRequest))
      const seen = JSON.stringify(result)
      if (scenario === 'failure') {
        check(
          !result.ok && result.failure._tag === 'PermissionsFailed',
          `expected PermissionsFailed: ${seen}`,
        )
        return
      }
      check(result.ok, `the check failed: ${seen}`)
      const answer = result.value
      checkEqual(answer.answer, scenario, 'the answer')
      if (answer.answer === 'deny') {
        check(answer.reason.trim().length > 0, 'a denial gives a reason')
      }
      if (answer.answer === 'pending') {
        check(
          Object.keys(answer).every((k) => k === 'answer' || k === 'decidedBy'),
          'a pending answer carries nothing but what made it pending',
        )
      } else {
        check(
          typeof answer.decidedBy === 'string' && answer.decidedBy !== '',
          'a decision names who decided',
        )
      }
    },
  }
}

function harnessCase(
  scenario: PermissionScenario,
  make: (scenario: PermissionScenario) => PermissionsPort,
): ConformanceCase {
  return {
    name: `${scenario}: the harness acts on the answer`,
    run: async () => {
      const tools = fakeTools([{ spec: echoTool }])
      const { items, last } = await sendAll(
        {
          model: scriptedModel((_request, n) =>
            n === 0 ? callTool('k1', 'echo', { text: 'hi' }) : reply('Done.'),
          ),
          tools,
          permissions: make(scenario),
          journal: memoryJournal(),
        },
        'c1',
        { ...hello, at: '2026-01-01T00:00:01.000Z' },
      )
      const seen = JSON.stringify(last)
      const result = items.find((i) => i.kind === 'tool_result')
      switch (scenario) {
        case 'allow':
          checkEqual(last, { type: 'final', final: { type: 'done' } }, 'the turn ends')
          checkEqual(tools.runs.length, 1, 'the tool ran')
          break
        case 'deny':
          checkEqual(last, { type: 'final', final: { type: 'done' } }, 'the turn ends')
          checkEqual(tools.runs.length, 0, 'the tool did not run')
          check(
            result?.kind === 'tool_result' && result.isError === true,
            'the model gets an error',
          )
          break
        case 'pending':
          checkEqual(last, { type: 'final', final: { type: 'waiting', callIds: ['k1'] } }, 'waits')
          checkEqual(tools.runs.length, 0, 'the tool did not run')
          break
        case 'failure':
          check(
            last?.type === 'failed' && last.failure._tag === 'PermissionsFailed',
            `the call to send fails with PermissionsFailed: ${seen}`,
          )
          checkEqual(tools.runs.length, 0, 'the tool did not run')
          break
      }
    },
  }
}

// The conformance suites against the repository's own implementations, and against broken ones
// they must reject.

import { describe, expect, test } from 'bun:test'
import {
  type JournalPort,
  memoryJournal,
  modelFromPromise,
  type ModelPort,
  PermissionsFailed,
  permissionsFromPromise,
} from '@workers-intelligence-commons/harness'
import { rulesPermissions } from '@workers-intelligence-commons/harness/permissions'
import {
  callTool,
  CONFORMANCE_USAGE,
  type ConformanceSuite,
  echoTool,
  fakePermissions,
  fakeTools,
  journalConformance,
  modelConformance,
  type ModelScenario,
  permissionsConformance,
  reply,
  runSuite,
  scriptedModel,
  toolsConformance,
} from '@workers-intelligence-commons/testing'
import { Effect } from 'effect'

function scenarioModel(scenario: ModelScenario): ModelPort {
  switch (scenario) {
    case 'text':
      return scriptedModel(() => reply('Hello.'), { usage: () => CONFORMANCE_USAGE })
    case 'tool_call':
      return scriptedModel(() => callTool('k1', 'echo', { text: 'hi' }))
    case 'failure':
      return scriptedModel(() => ({ error: 'refused' }))
    case 'cut_short':
      return scriptedModel(() => ({ cutShort: 'output_limit' }))
    case 'endless':
      return modelFromPromise({
        contextSize: 1000,
        reasoningLevels: [],
        async *stream(_request, signal) {
          while (true) {
            signal.throwIfAborted()
            await new Promise((resolve) => setTimeout(resolve, 1))
            yield { type: 'text_delta', text: 'more ' }
          }
        },
      })
  }
}

runSuite(journalConformance('memoryJournal', memoryJournal), { describe, test })
runSuite(modelConformance('scriptedModel', scenarioModel), { describe, test })
runSuite(
  permissionsConformance(
    'fakePermissions',
    (scenario) =>
      scenario === 'failure'
        ? permissionsFromPromise({
            check: () => Promise.reject(new PermissionsFailed({ message: 'unreachable' })),
          })
        : fakePermissions(
            scenario === 'deny'
              ? { answer: 'deny', reason: 'Not now.', decidedBy: 'test' }
              : { answer: scenario, decidedBy: 'test' },
          ),
    { scenarios: ['allow', 'deny', 'pending', 'failure'] },
  ),
  { describe, test },
)
runSuite(
  permissionsConformance('rulesPermissions', (scenario) =>
    rulesPermissions({
      rules: [],
      otherwise:
        scenario === 'deny'
          ? { answer: 'deny', reason: 'Not now.' }
          : { answer: scenario === 'pending' ? 'pending' : 'allow' },
    }),
  ),
  { describe, test },
)
runSuite(
  toolsConformance('fakeTools', () => ({
    tools: fakeTools(),
    call: { tool: echoTool.name, input: { text: 'hi' } },
  })),
  { describe, test },
)

/** The names of the cases a suite fails. */
async function failing(suite: ConformanceSuite): Promise<string[]> {
  const failed: string[] = []
  for (const c of suite.cases) await c.run().catch(() => failed.push(c.name))
  return failed
}

/** A journal that appends after whatever is last, ignoring the item the write expects. */
function blindJournal(): JournalPort {
  const inner = memoryJournal()
  return {
    read: inner.read,
    setMeta: inner.setMeta,
    append: (id, _expected, items) =>
      Effect.flatMap(inner.read(id), (current) =>
        inner.append(id, current.at(-1)?.id ?? null, items),
      ),
  }
}

/** Throws on a provider refusal instead of reporting `ModelFailed`. */
const crashingModel = (scenario: ModelScenario): ModelPort =>
  scenario === 'failure'
    ? modelFromPromise({
        contextSize: 1000,
        reasoningLevels: [],
        // oxlint-disable-next-line require-yield
        async *stream() {
          throw new Error('500')
        },
      })
    : scenarioModel(scenario)

/** Streams deltas that do not add up to the text it answers. */
const mismatchedModel = (scenario: ModelScenario): ModelPort =>
  scenario === 'text'
    ? modelFromPromise({
        contextSize: 1000,
        reasoningLevels: [],
        async *stream() {
          yield { type: 'text_delta', text: 'Hi' }
          yield { type: 'part', part: { type: 'text', text: 'Hello.' } }
          yield { type: 'usage', usage: CONFORMANCE_USAGE }
        },
      })
    : scenarioModel(scenario)

/** Hands back the call it was cutting, as if the response had ended normally. */
const truncatingModel = (scenario: ModelScenario): ModelPort =>
  scenario === 'cut_short'
    ? scriptedModel(() => callTool('k1', 'echo', { text: 'h' }))
    : scenarioModel(scenario)

/** Denies with a blank reason. */
const silentDenial = () => fakePermissions({ answer: 'deny', reason: ' ', decidedBy: 'test' })

describe('the suites reject broken implementations', () => {
  test('a journal that ignores the expected last item', async () => {
    expect(await failing(journalConformance('broken', blindJournal))).toEqual([
      'refuses a write whose expected last item is not the last one, and writes nothing',
      'accepts only one of two writes that expect the same last item',
    ])
  })

  test('a model that crashes instead of reporting the provider refusal', async () => {
    expect(await failing(modelConformance('broken', crashingModel))).toEqual([
      'fails with ModelFailed when the provider refuses',
    ])
  })

  test('a model whose deltas do not match its text', async () => {
    expect(await failing(modelConformance('broken', mismatchedModel))).toEqual([
      'streams the text in deltas, then sends it whole as a part',
    ])
  })

  test('a model that hands back a truncated call as a finished response', async () => {
    expect(await failing(modelConformance('broken', truncatingModel))).toEqual([
      'fails with ModelCutShort at the output limit, and sends no truncated call',
    ])
  })

  test('a permissions port that denies without a reason', async () => {
    expect(
      await failing(permissionsConformance('broken', silentDenial, { scenarios: ['deny'] })),
    ).toEqual(['deny: answers the port itself'])
  })
})

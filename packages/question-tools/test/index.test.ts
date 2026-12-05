import { describe, expect, test } from 'bun:test'
import { runSuite, toolsConformance } from '@workers-intelligence-commons/testing'
import {
  type AssistantPart,
  createHarness,
  type FinalState,
  type Input,
  type Item,
  memoryJournal,
  modelFromPromise,
  type ModelRequest,
  permissionsFromPromise,
  type ToolRequest,
} from '@workers-intelligence-commons/harness'
import { Effect } from 'effect'

import {
  answerInput,
  answerParts,
  askUserSpec,
  askUserTools,
  readQuestion,
} from '@workers-intelligence-commons/question-tools'

const request = (input: unknown, tool = 'ask_user'): ToolRequest => ({
  conversationId: 'c1',
  callId: 'k1',
  tool,
  input,
  mode: 'awaited',
  at: '2026-01-01T00:00:00.000Z',
})

const text = (answer: Parameters<typeof answerParts>[0]) => answerParts(answer)[0]
const run = (r: ToolRequest) => Effect.runPromise(askUserTools.run(r))

describe('readQuestion', () => {
  test('reads each kind of question and drops the keys it does not use', () => {
    expect(
      readQuestion({
        kind: 'choice',
        question: 'Which one?',
        options: [{ label: 'A' }, { label: 'B', description: 'The second' }],
        background: true,
      }),
    ).toEqual({
      question: {
        kind: 'choice',
        question: 'Which one?',
        options: [{ label: 'A' }, { label: 'B', description: 'The second' }],
      },
    })
    expect(readQuestion({ kind: 'text', question: 'Why?', placeholder: 'Because' })).toEqual({
      question: { kind: 'text', question: 'Why?', placeholder: 'Because' },
    })
    expect(readQuestion({ kind: 'confirm', question: 'Go?', options: [] })).toEqual({
      question: { kind: 'confirm', question: 'Go?' },
    })
    const fields = [
      { name: 'size', label: 'Size', type: 'choice', options: ['S', 'M'] },
      { name: 'urgent', label: 'Urgent', type: 'boolean', required: true },
    ]
    expect(readQuestion({ kind: 'form', question: 'Details', fields })).toEqual({
      question: { kind: 'form', question: 'Details', fields } as never,
    })
  })

  test('refuses a question that lacks what its kind needs', () => {
    expect(readQuestion('Which one?')).toHaveProperty('error')
    expect(readQuestion({ kind: 'choice', question: 'Which one?' })).toHaveProperty('error')
    expect(readQuestion({ kind: 'multiple', question: 'Which?', options: [{}] })).toHaveProperty(
      'error',
    )
    expect(readQuestion({ kind: 'poll', question: 'Which one?' })).toHaveProperty('error')
    expect(
      readQuestion({
        kind: 'form',
        question: 'Details',
        fields: [{ name: 'size', label: 'Size', type: 'choice' }],
      }),
    ).toHaveProperty('error')
  })
})

describe('answerParts', () => {
  // The model reads the answer as the person's speech, so it must be in their words.
  test('renders each kind of answer in the words of the person', () => {
    expect(text({ kind: 'choice', label: 'Option B' })).toEqual({ type: 'text', text: 'Option B' })
    expect(text({ kind: 'multiple', labels: ['A', 'C'] })).toEqual({ type: 'text', text: 'A, C' })
    expect(text({ kind: 'multiple', labels: [] })).toEqual({ type: 'text', text: 'None of them.' })
    expect(text({ kind: 'text', text: 'Do that instead' })).toEqual({
      type: 'text',
      text: 'Do that instead',
    })
    expect(text({ kind: 'confirm', yes: false })).toEqual({ type: 'text', text: 'No.' })
    expect(text({ kind: 'form', values: { name: 'Ada', urgent: true, count: 3 } })).toEqual({
      type: 'text',
      text: 'name: Ada\nurgent: yes\ncount: 3',
    })
  })
})

describe('askUserTools', () => {
  test('lists ask_user, which the model may await or run in the background', async () => {
    expect(await Effect.runPromise(askUserTools.list('c1'))).toEqual([askUserSpec])
    expect(askUserSpec.modes).toEqual(['awaited', 'background'])
  })

  test('a valid question waits for its answer, an invalid one ends with an error', async () => {
    expect(await run(request({ kind: 'confirm', question: 'Go?' }))).toEqual({ type: 'running' })
    const invalid = await run(request({ kind: 'choice', question: 'Which?' }))
    expect(invalid).toMatchObject({ type: 'done', isError: true })
  })

  test('another tool name fails with ToolFailed', async () => {
    const failure = await Effect.runPromise(Effect.flip(askUserTools.run(request({}, 'other'))))
    expect(failure._tag).toBe('ToolFailed')
  })
})

describe('through the harness', () => {
  const question = { kind: 'choice', question: 'Which one?', options: [{ label: 'A' }] }

  function harnessAsking(background: boolean) {
    const requests: ModelRequest[] = []
    const harness = createHarness({
      model: modelFromPromise({
        contextSize: 100_000,
        reasoningLevels: ['off'],
        async *stream(req) {
          requests.push(req)
          const part: AssistantPart =
            requests.length === 1
              ? {
                  type: 'tool_call',
                  callId: 'q1',
                  tool: 'ask_user',
                  input: background ? { ...question, background: true } : question,
                }
              : { type: 'text', text: 'Thanks.' }
          yield { type: 'part', part }
        },
      }),
      tools: askUserTools,
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal: memoryJournal(),
    })
    const send = async (input: Input) => {
      const items: Item[] = []
      let final: FinalState | undefined
      for await (const event of harness.send('c1', input)) {
        if (event.type === 'item') items.push(event.item)
        else if (event.type === 'final') final = event.final
        else if (event.type === 'failed') throw new Error(event.failure._tag)
      }
      return { items, final }
    }
    return { send, requests }
  }

  const hello: Input = {
    type: 'message',
    parts: [{ type: 'text', text: 'Hello' }],
    at: '2026-01-01T00:00:00.000Z',
  }

  test('an awaited question waits, and the answer resumes the model as the call result', async () => {
    const { send, requests } = harnessAsking(false)
    const first = await send(hello)
    expect(first.final).toEqual({ type: 'waiting', callIds: ['q1'] })
    expect(requests).toHaveLength(1)

    const second = await send(
      answerInput('q1', { kind: 'choice', label: 'A' }, '2026-01-01T00:01:00.000Z'),
    )
    expect(second.items.find((i) => i.kind === 'tool_result')).toMatchObject({
      callId: 'q1',
      output: [{ type: 'text', text: 'A' }],
    })
    expect(second.final).toEqual({ type: 'done' })
    expect(requests).toHaveLength(2)
  })

  test('a background question gives a receipt, and the answer arrives as its outcome', async () => {
    const { send, requests } = harnessAsking(true)
    const first = await send(hello)
    expect(first.items.find((i) => i.kind === 'tool_result')).toMatchObject({ receipt: true })
    expect(requests).toHaveLength(2)

    const second = await send(
      answerInput('q1', { kind: 'choice', label: 'A' }, '2026-01-01T00:01:00.000Z'),
    )
    expect(second.items.find((i) => i.kind === 'tool_outcome')).toMatchObject({
      callId: 'q1',
      output: [{ type: 'text', text: 'A' }],
    })
  })
})

runSuite(
  toolsConformance('askUserTools', () => ({
    tools: askUserTools,
    call: { tool: 'ask_user', input: { kind: 'confirm', question: 'Go on?' } },
  })),
  { describe, test },
)

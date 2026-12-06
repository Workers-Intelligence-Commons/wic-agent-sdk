import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { runSuite, toolsConformance } from '@workers-intelligence-commons/testing'

import {
  ANSWER,
  ASK,
  CREATE_CHILD,
  decideLineage,
  LineageCrashed,
  LineageFailed,
  type LineageFailure,
  lineageFromPromise,
  type LineagePort,
  lineageTools,
  parseCall,
  type Place,
  SEND_MESSAGE,
  STOP_CONVERSATION,
} from '@workers-intelligence-commons/lineage'

import { call, memoryTree, say, world } from './world.ts'

/** What the rules answer a `create_child` from `caller`, with budget left. */
const create = (caller: Place, maxDepth?: number) =>
  decideLineage(CREATE_CHILD, {
    caller,
    budgetLeft: 5,
    ...(maxDepth !== undefined ? { maxDepth } : {}),
  }).answer

describe('the lineage rules', () => {
  const root = { id: 'root', ancestors: [] }
  const a = { id: 'a', ancestors: ['root'] }
  const b = { id: 'b', ancestors: ['root'] }
  const ax = { id: 'a/x', ancestors: ['a', 'root'] }
  const other = { id: 'other', ancestors: [] }

  const spent = (tool: Parameters<typeof decideLineage>[0]) =>
    decideLineage(tool, { caller: a, target: b, budgetLeft: 0, askedCaller: true }).answer

  test('a conversation stops its descendants, and nothing else', () => {
    const stop = (caller: typeof a, target: typeof a) =>
      decideLineage(STOP_CONVERSATION, { caller, target, budgetLeft: 5 }).answer
    expect(stop(root, a)).toBe('allow')
    expect(stop(root, ax)).toBe('allow')
    expect(stop(a, ax)).toBe('allow')
    expect(stop(a, b)).toBe('deny')
    expect(stop(a, root)).toBe('deny')
    expect(stop(ax, a)).toBe('deny')
    expect(stop(a, a)).toBe('deny')
  })

  test('messages, questions and answers stay inside one tree', () => {
    for (const tool of [SEND_MESSAGE, ASK, ANSWER] as const) {
      const decide = (caller: typeof a, target: typeof a) =>
        decideLineage(tool, { caller, target, budgetLeft: 5, askedCaller: true }).answer
      expect(decide(a, b)).toBe('allow')
      expect(decide(ax, root)).toBe('allow')
      expect(decide(a, other)).toBe('deny')
      expect(decide(a, a)).toBe('deny')
    }
  })

  const answer = (askedCaller: boolean) =>
    decideLineage(ANSWER, { caller: a, target: b, budgetLeft: 5, askedCaller }).answer
  const ask = (awaitsCaller: boolean) =>
    decideLineage(ASK, { caller: ax, target: a, budgetLeft: 5, awaitsCaller }).answer

  test('a conversation answers only a question or task it was given', () => {
    expect(answer(true)).toBe('allow')
    expect(answer(false)).toBe('deny')
  })

  test('a conversation cannot ask one that waits for it', () => {
    expect(ask(false)).toBe('allow')
    expect(ask(true)).toBe('deny')
  })

  test('a spent budget denies creating, messaging and asking, but not answering', () => {
    expect(spent(CREATE_CHILD)).toBe('deny')
    expect(spent(SEND_MESSAGE)).toBe('deny')
    expect(spent(ASK)).toBe('deny')
    expect(spent(ANSWER)).toBe('allow')
  })

  test('a tree grows down to its maximum depth, and without one has no limit', () => {
    expect([create(root, 1), create(a, 1), create(ax, 2)]).toEqual(['allow', 'deny', 'deny'])
    expect(create({ id: 'deep', ancestors: Array.from({ length: 50 }, (_, i) => `p${i}`) })).toBe(
      'allow',
    )
  })

  test('an input that lacks a field is refused with what is missing', () => {
    expect(parseCall(SEND_MESSAGE, { conversation: 'a' })).toEqual({
      error: 'The input needs text as text.',
    })
  })
})

const sendToA = (id: string) => call(id, SEND_MESSAGE, { conversation: 'a', text: `hello ${id}` })

const runAt = (
  tool: string,
  conversationId: string,
  callId: string,
  input: unknown,
  at: string,
) => ({ conversationId, callId, tool, input, mode: 'awaited' as const, at })

/** The port, except that the first call of `step` stops the run before it acts, like a Worker cut. */
function cutBefore(port: LineagePort, step: keyof LineagePort): LineagePort {
  let cut = false
  const original = port[step] as (...args: unknown[]) => Effect.Effect<unknown, LineageFailure>
  return {
    ...port,
    [step]: (...args: unknown[]) => {
      if (cut) return original(...args)
      cut = true
      return Effect.die('cut short')
    },
  }
}

/** Runs a call that a cut stops midway, and checks that it did stop. */
const cutShort = async (run: Effect.Effect<unknown, unknown>) => {
  const exit = await Effect.runPromiseExit(run)
  expect(exit._tag).toBe('Failure')
}

describe('conversations in a tree', () => {
  test('an awaited delegation gets the child’s result as the outcome of its call', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0 ? call('c1', CREATE_CHILD, { name: 'helper', task: 'Add 2 and 2.' }) : say('Done.'),
      'root/c1': (_r, n) =>
        n === 0 ? call('h1', ANSWER, { conversation: 'root', question: 'c1', text: '4' }) : say(''),
    })
    await w.run('root', 'Delegate the sum.')

    expect(w.tree.created).toEqual(['root/c1'])
    const task = w.items('root/c1').find((i) => i.kind === 'agent_message')
    expect(task?.kind === 'agent_message' && task.agent).toBe('root')
    expect(task?.kind === 'agent_message' && task.trust).toBe('known')
    expect(JSON.stringify(task)).toContain('question \\"c1\\"')
    expect(w.results('root')).toEqual([
      { callId: 'c1', text: 'From conversation "root/c1":\n\n4', isError: false },
    ])
    expect(w.items('root').at(-1)).toMatchObject({ kind: 'text', text: 'Done.' })
  })

  test('a child created in the background is known by the call that created it, and stops with its subtree', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0
          ? call('c1', CREATE_CHILD, { name: 'h', task: 'Wait.', background: true })
          : n === 1
            ? call('c2', STOP_CONVERSATION, { conversation: 'c1' })
            : say('Stopped.'),
    })
    w.tree.link('root/c1/deep', 'root/c1')
    await w.run('root', 'Go.')
    expect(w.tree.created).toEqual(['root/c1'])
    expect(w.tree.stopped).toEqual(['root/c1', 'root/c1/deep'])
    expect(w.results('root').find((r) => r.callId === 'c2')?.text).toBe(
      'Stopped root/c1 and 1 conversation below it.',
    )
  })

  test('a child at the maximum depth cannot create children of its own', async () => {
    const w = world(
      {
        root: (_r, n) =>
          n === 0 ? call('c1', CREATE_CHILD, { name: 'h', task: 'Split it.' }) : say('Done.'),
        'root/c1': (_r, n) =>
          n === 0
            ? call('h1', CREATE_CHILD, { name: 'g', task: 'Part one.' })
            : n === 1
              ? call('h2', ANSWER, { conversation: 'root', question: 'c1', text: 'Alone.' })
              : say(''),
      },
      10,
      1,
    )
    await w.run('root', 'Go.')
    expect(w.tree.created).toEqual(['root/c1'])
    expect(w.results('root/c1').find((r) => r.callId === 'h1')).toMatchObject({
      text: 'Permission denied: The tree cannot grow deeper: its maximum depth is 1.',
      isError: true,
    })
  })

  test('a conversation cannot stop its parent or its sibling', async () => {
    const w = world({
      a: (_r, n) =>
        n === 0
          ? [
              ...call('s1', STOP_CONVERSATION, { conversation: 'root' }),
              ...call('s2', STOP_CONVERSATION, { conversation: 'b' }),
            ]
          : say('Tried.'),
    })
    w.tree.link('a', 'root')
    w.tree.link('b', 'root')
    await w.run('a', 'Stop the others.')
    expect(w.tree.stopped).toEqual([])
    expect(w.results('a').map((r) => [r.callId, r.isError])).toEqual([
      ['s1', true],
      ['s2', true],
    ])
    expect(w.results('a')[0]?.text).toContain('can stop only its children')
    const decision = w.items('a').find((i) => i.kind === 'permission')
    expect(decision).toMatchObject({ answer: 'deny', decidedBy: 'lineage' })
  })

  test('messages between agents stop once the tree’s budget is spent', async () => {
    const w = world({ root: (_r, n) => (n < 3 ? sendToA(`m${n}`) : say('Enough.')) }, 2)
    w.tree.link('a', 'root')
    await w.run('root', 'Talk to a.')
    expect(w.results('root').map((r) => r.isError)).toEqual([false, false, true])
    expect(w.results('root')[2]?.text).toContain('budget for messages between agents')
    expect(w.items('a').filter((i) => i.kind === 'agent_message')).toHaveLength(2)
  })

  test('an answer to a call that was never asked of the caller is refused and delivers nothing', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0
          ? call('c1', CREATE_CHILD, { name: 'a', task: 'Work.', background: true })
          : say('Waiting.'),
      // The sibling knows the question identifier, but the task was not given to it.
      'root/b': (_r, n) =>
        n === 0
          ? call('f1', ANSWER, { conversation: 'root', question: 'c1', text: 'forged' })
          : say(''),
    })
    w.tree.link('root/b', 'root')
    await w.run('root', 'Go.')
    await w.run('root/b', 'Try.')
    expect(w.results('root/b')[0]).toMatchObject({ callId: 'f1', isError: true })
    expect(w.items('root').some((i) => i.kind === 'tool_outcome')).toBe(false)
    expect(w.tree.questions()).toHaveLength(1)
  })

  test('stopping a child fails the call that waits for it, so the parent goes on', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0
          ? call('c1', CREATE_CHILD, { name: 'h', task: 'Wait.', background: true })
          : n === 1
            ? call('c2', STOP_CONVERSATION, { conversation: 'c1' })
            : say('Moving on.'),
    })
    await w.run('root', 'Go.')
    expect(w.results('root').find((r) => r.callId === 'c1' && r.isError)?.text).toBe(
      'Conversation "root/c1" was stopped before it answered.',
    )
    expect(w.tree.questions()).toEqual([])
    expect(w.items('root').at(-1)).toMatchObject({ kind: 'text', text: 'Moving on.' })
  })

  test('a child cannot ask a parent that awaits it, which could never read the question', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0 ? call('c1', CREATE_CHILD, { name: 'h', task: 'Work.' }) : say('Done.'),
      'root/c1': (_r, n) =>
        n === 0
          ? call('q1', ASK, { conversation: 'root', question: 'Which file?' })
          : n === 1
            ? call('h1', ANSWER, { conversation: 'root', question: 'c1', text: 'Did it.' })
            : say(''),
    })
    await w.run('root', 'Delegate.')
    expect(w.results('root/c1')[0]).toMatchObject({ callId: 'q1', isError: true })
    expect(w.results('root/c1')[0]?.text).toContain('waiting for your answer')
    expect(w.items('root').at(-1)).toMatchObject({ kind: 'text', text: 'Done.' })
  })

  test('a call run again under the same identifier acts once', async () => {
    const tree = memoryTree(10)
    const tools = lineageTools({ port: tree.port })
    const request = {
      conversationId: 'root',
      callId: 'c1',
      tool: CREATE_CHILD,
      input: { name: 'h', task: 'Work.' },
      mode: 'awaited' as const,
      at: '2026-01-01T00:00:00.000Z',
    }
    const first = await Effect.runPromise(tools.run(request))
    const again = await Effect.runPromise(tools.run(request))
    expect([first, again]).toEqual([{ type: 'running' }, { type: 'running' }])
    expect(tree.created).toEqual(['root/c1'])
    expect(tree.queue).toHaveLength(1)
  })

  test('a message or an answer run again under the same identifier is delivered once', async () => {
    const tree = memoryTree(10)
    tree.link('a', 'root')
    const tools = lineageTools({ port: tree.port })
    const message = { conversation: 'a', text: 'Hello.' }
    const first = await Effect.runPromise(
      tools.run(runAt(SEND_MESSAGE, 'root', 'm1', message, '2026-01-01T00:00:01.000Z')),
    )
    const again = await Effect.runPromise(
      tools.run(runAt(SEND_MESSAGE, 'root', 'm1', message, '2026-01-01T00:00:09.000Z')),
    )
    expect(again).toEqual(first)
    expect(tree.queue).toHaveLength(1)
    expect(await Effect.runPromise(tree.port.budgetLeft('root'))).toBe(9)

    await Effect.runPromise(
      tree.port.openQuestion({ asker: 'root', callId: 'q1', addressee: 'a', mode: 'awaited' }),
    )
    const answer = { conversation: 'root', question: 'q1', text: 'Yes.' }
    const answered = await Effect.runPromise(
      tools.run(runAt(ANSWER, 'a', 'r1', answer, '2026-01-01T00:00:10.000Z')),
    )
    const answeredAgain = await Effect.runPromise(
      tools.run(runAt(ANSWER, 'a', 'r1', answer, '2026-01-01T00:00:11.000Z')),
    )
    expect(answered).toEqual({
      type: 'done',
      output: [{ type: 'text', text: 'Delivered to root.' }],
    })
    expect(answeredAgain).toEqual(answered)
    expect(tree.queue).toHaveLength(2)
    // The answer carries the trust given to agents into the turn it starts.
    expect(tree.queue[1]?.input).toMatchObject({ type: 'tool_outcome', trust: 'known' })
  })

  test('an answer cut short at any step is delivered when it runs again', async () => {
    for (const step of ['deliver', 'keepResult', 'closeQuestion'] as const) {
      const tree = memoryTree(10)
      tree.link('a', 'root')
      await Effect.runPromise(
        tree.port.openQuestion({ asker: 'root', callId: 'q1', addressee: 'a', mode: 'awaited' }),
      )
      const request = runAt(
        ANSWER,
        'a',
        'r1',
        { conversation: 'root', question: 'q1', text: 'Yes.' },
        '2026-01-01T00:00:10.000Z',
      )
      await cutShort(lineageTools({ port: cutBefore(tree.port, step) }).run(request))
      const again = await Effect.runPromise(lineageTools({ port: tree.port }).run(request))
      expect(again).toEqual({
        type: 'done',
        output: [{ type: 'text', text: 'Delivered to root.' }],
      })
      expect(tree.queue.some((q) => q.input.type === 'tool_outcome')).toBe(true)
      expect(tree.questions()).toEqual([])
    }
  })

  test('a stop cut short at any step still fails the calls that wait for what it stopped', async () => {
    for (const step of ['stop', 'deliver', 'closeQuestion'] as const) {
      const tree = memoryTree(10)
      tree.link('root/h', 'root')
      await Effect.runPromise(
        tree.port.openQuestion({
          asker: 'root',
          callId: 'c1',
          addressee: 'root/h',
          mode: 'awaited',
        }),
      )
      const request = runAt(
        STOP_CONVERSATION,
        'root',
        's1',
        { conversation: 'root/h' },
        '2026-01-01T00:00:10.000Z',
      )
      await cutShort(lineageTools({ port: cutBefore(tree.port, step) }).run(request))
      await Effect.runPromise(lineageTools({ port: tree.port }).run(request))
      expect(tree.queue.map((q) => [q.conversationId, q.input.type])).toContainEqual([
        'root',
        'tool_outcome',
      ])
      expect(tree.questions()).toEqual([])
    }
  })

  test('a question or a task cut short at any step spends the budget exactly once', async () => {
    const steps = ['openQuestion', 'spend', 'deliver', 'keepResult'] as const
    const asks = [
      [ASK, { conversation: 'a', question: 'Which file?' }, steps],
      [CREATE_CHILD, { name: 'h', task: 'Work.' }, [...steps, 'create']],
    ] as const
    for (const [tool, input, cuts] of asks) {
      for (const step of cuts) {
        const tree = memoryTree(10)
        tree.link('a', 'root')
        const request = runAt(tool, 'root', 'c1', input, '2026-01-01T00:00:10.000Z')
        await cutShort(lineageTools({ port: cutBefore(tree.port, step) }).run(request))
        const again = await Effect.runPromise(lineageTools({ port: tree.port }).run(request))
        expect(again).toEqual({ type: 'running' })
        expect(await Effect.runPromise(tree.port.budgetLeft('root'))).toBe(9)
        expect(tree.questions()).toHaveLength(1)
        expect(tree.queue.length).toBeGreaterThan(0)
      }
    }
  })

  test('a message cut short at any step spends the budget exactly once', async () => {
    for (const step of ['spend', 'deliver', 'keepResult'] as const) {
      const tree = memoryTree(10)
      tree.link('a', 'root')
      const message = { conversation: 'a', text: 'Hi.' }
      const request = runAt(SEND_MESSAGE, 'root', 'm1', message, '2026-01-01T00:00:10.000Z')
      await cutShort(lineageTools({ port: cutBefore(tree.port, step) }).run(request))
      await Effect.runPromise(lineageTools({ port: tree.port }).run(request))
      expect(await Effect.runPromise(tree.port.budgetLeft('root'))).toBe(9)
    }
  })

  test('the last message of a budget is not refused when its call runs again', async () => {
    const tree = memoryTree(1)
    tree.link('a', 'root')
    const message = { conversation: 'a', text: 'Hi.' }
    const request = runAt(SEND_MESSAGE, 'root', 'm1', message, '2026-01-01T00:00:10.000Z')
    await cutShort(lineageTools({ port: cutBefore(tree.port, 'deliver') }).run(request))
    const again = await Effect.runPromise(lineageTools({ port: tree.port }).run(request))
    expect(again).toEqual({ type: 'done', output: [{ type: 'text', text: 'Delivered to a.' }] })
  })

  test('two equal messages of one turn both reach their target', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0
          ? [
              ...call('m1', SEND_MESSAGE, { conversation: 'a', text: 'Ping.' }),
              ...call('m2', SEND_MESSAGE, { conversation: 'a', text: 'Ping.' }),
            ]
          : say('Sent.'),
    })
    w.tree.link('a', 'root')
    await w.run('root', 'Ping a twice.')
    expect(w.items('a').filter((i) => i.kind === 'agent_message')).toHaveLength(2)
  })

  test('a child that did not get its task is named in the failure, and nothing waits for it', async () => {
    const tree = memoryTree(10)
    const tools = lineageTools({
      port: {
        ...tree.port,
        deliver: () => Effect.fail(new LineageFailed({ message: 'queue full.' })),
      },
    })
    const failure = await Effect.runPromise(
      Effect.flip(
        tools.run(
          runAt(
            CREATE_CHILD,
            'root',
            'c1',
            { name: 'h', task: 'Work.' },
            '2026-01-01T00:00:00.000Z',
          ),
        ),
      ),
    )
    expect(failure).toMatchObject({ _tag: 'ToolFailed' })
    expect((failure as { message: string }).message).toContain('The child h (root/c1) exists')
    expect(tree.created).toEqual(['root/c1'])
    expect(tree.questions()).toEqual([])
  })

  test('a question goes only to a conversation of the same tree', async () => {
    const w = world({
      root: (_r, n) =>
        n === 0 ? call('q1', ASK, { conversation: 'stranger', question: '?' }) : say(''),
    })
    await w.run('root', 'Ask.')
    expect(w.results('root')[0]).toMatchObject({ isError: true })
    expect(w.results('root')[0]?.text).toContain('not in the same tree')
  })
})

describe('lineageFromPromise', () => {
  const base = {
    create: () => undefined,
    parentOf: () => null,
    childrenOf: () => [],
    deliver: () => undefined,
    stop: () => undefined,
    budgetLeft: () => 1,
    spend: () => true,
    openQuestion: () => undefined,
    closeQuestion: () => null,
    questionsOf: () => [],
    resultOf: () => null,
    keepResult: () => undefined,
  }

  test('keeps a LineageFailed and turns any other throw into LineageCrashed', async () => {
    const port = lineageFromPromise({
      ...base,
      parentOf: async () => {
        throw { _tag: 'LineageFailed', message: 'unknown conversation' }
      },
      childrenOf: () => {
        throw new Error('boom')
      },
    })
    const failed = await Effect.runPromise(Effect.flip(port.parentOf('x')))
    expect(failed).toBeInstanceOf(LineageFailed)
    expect(failed).toMatchObject({ message: 'unknown conversation' })
    const crashed = await Effect.runPromise(Effect.flip(port.childrenOf('x')))
    expect(crashed).toBeInstanceOf(LineageCrashed)
    expect(await Effect.runPromise(port.budgetLeft('x'))).toBe(1)
  })
})

runSuite(
  toolsConformance('lineageTools', () => {
    const tree = memoryTree(10)
    tree.link('a', 'root')
    return {
      tools: lineageTools({ port: tree.port }),
      conversationId: 'root',
      call: { tool: SEND_MESSAGE, input: { conversation: 'a', text: 'Hello.' } },
    }
  }),
  { describe, test },
)

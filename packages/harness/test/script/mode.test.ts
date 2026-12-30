// The script mode through `send`, with the real engine, the real decision logic and the in-memory
// journal. A scripted model stands in for a provider.

import { describe, expect, test } from 'bun:test'
import { Effect, Stream } from 'effect'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import {
  type AssistantPart,
  createHarness,
  type HarnessEvent,
  type HarnessOptions,
  type Input,
  type InputBody,
  type Item,
  type ItemOf,
  journalViolations,
  memoryJournal,
  type ModelEvent,
  type ModelRequest,
  type PermissionAnswer,
  type PermissionRequest,
  permissionsFromPromise,
  type PromiseScriptImages,
  replay,
  type ScriptMode,
  type SendFailed,
  type ToolRequest,
  type ToolRun,
  ToolFailed,
  toolsFromPromise,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'
import { rulesPermissions } from '@workers-intelligence-commons/harness/permissions'
import { isolateScripts } from '@workers-intelligence-commons/harness/script'
import { inputErrors } from '../../src/validate.ts'
import { processScripts } from '@workers-intelligence-commons/harness/script/node'

const wasm = await WebAssembly.compile(
  await readFile(fileURLToPath(import.meta.resolve('quickjs-wasi/quickjs.wasm'))),
)

const tool = (name: string, more: Partial<ToolSpec> = {}): ToolSpec => ({
  name,
  description: `The ${name} tool. It has more to say.`,
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  modes: ['awaited'],
  ...more,
})
const TOOLS = [
  tool('search', { annotations: { readOnlyHint: true } }),
  tool('send', { annotations: { destructiveHint: true }, meta: { origin: 'mail' } }),
  tool('report', { modes: ['background'], backgroundLimitMs: 60_000 }),
]

const say = (text: string): AssistantPart[] => [{ type: 'text', text }]
const script = (code: string, callId = 's1'): AssistantPart[] => [
  { type: 'tool_call', callId, tool: 'run_script', input: { script: code } },
]
const behind = (code: string, callId = 's1'): AssistantPart[] => [
  { type: 'tool_call', callId, tool: 'run_script', input: { script: code, background: true } },
]
/** What the scripts that ran in the background gave the model. */
const outcomeOf = (items: readonly Item[]) =>
  items.flatMap((i) =>
    i.kind === 'tool_outcome'
      ? [i.output.map((p) => (p.type === 'text' ? p.text : '')).join('')]
      : [],
  )
const list = (input: unknown, callId = 'l1'): AssistantPart[] => [
  { type: 'tool_call', callId, tool: 'list_functions', input },
]
const text = (t: string) => [{ type: 'text' as const, text: t }]
const done = (t: string): ToolRun => ({ type: 'done', output: text(t) })
const hello: InputBody = { type: 'message', parts: text('Hello') }

/** A place for images whose bytes a test can change. */
function imagePlace() {
  const kept = new Map<string, Uint8Array>()
  const images: PromiseScriptImages = {
    save: async ({ callId }, image) => void kept.set(callId, image.slice()),
    load: async ({ callId }) => kept.get(callId),
    remove: async ({ callId }) => void kept.delete(callId),
  }
  return { kept, images }
}

type World = {
  answers: AssistantPart[][]
  tools?: ToolSpec[]
  tool?: (request: ToolRequest) => ToolRun | Promise<ToolRun>
  permission?: (request: PermissionRequest) => PermissionAnswer
  options?: Partial<HarnessOptions>
}

function world(w: World) {
  const journal = memoryJournal()
  const requests: ModelRequest[] = []
  const runs: ToolRequest[] = []
  const checked: PermissionRequest[] = []
  let n = 0
  const harness = createHarness({
    instructions: 'Be brief.',
    toolMode: 'script',
    script: isolateScripts({ wasm, now: () => performance.now() }),
    model: {
      contextSize: 100_000,
      reasoningLevels: [],
      stream: (request) =>
        Stream.suspend(() => {
          requests.push(request)
          const answer = w.answers[n++] ?? say('Nothing more')
          return Stream.fromIterable(answer.map((part): ModelEvent => ({ type: 'part', part })))
        }),
    },
    tools: toolsFromPromise({
      list: () => w.tools ?? TOOLS,
      run: async (request) => {
        runs.push(request)
        return w.tool?.(request) ?? done(`${request.tool} ok`)
      },
    }),
    permissions: permissionsFromPromise({
      check: (request) => {
        checked.push(request)
        return w.permission?.(request) ?? { answer: 'allow', decidedBy: 'test' }
      },
    }),
    journal,
    ...w.options,
  })
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const send = async (
    body: InputBody & Partial<Pick<Input, 'at' | 'opening'>>,
    options: { stop?: AbortSignal } = {},
  ) => {
    const events: (HarnessEvent | SendFailed)[] = []
    const input = { at: new Date((clock += 1000)).toISOString(), ...body } as Input
    for await (const event of harness.send('c1', input, options)) events.push(event)
    expect(journalViolations(journal.items('c1'))).toEqual([])
    return events
  }
  const items = () => journal.items('c1')
  return {
    harness,
    send,
    items,
    requests,
    runs,
    checked,
    journal,
    result: (callId = 's1') => resultOf(items(), callId),
    functionCalls: () => items().filter((i) => i.kind === 'function_call'),
  }
}

function resultOf(items: readonly Item[], callId: string) {
  const found = items.filter(
    (i): i is ItemOf<'tool_result'> =>
      'callId' in i && i.callId === callId && i.kind === 'tool_result',
  )
  expect(found.length).toBeLessThanOrEqual(1)
  const [item] = found
  if (!item) return undefined
  const said = item.output.map((p) => (p.type === 'text' ? p.text : '')).join('')
  return { text: said, isError: item.isError === true }
}

const finalOf = (events: readonly (HarnessEvent | SendFailed)[]) => {
  const event = events.at(-1)
  return event?.type === 'final' ? event.final : event
}

describe('what the model sees', () => {
  test('two tools and nothing else, whatever the application has', async () => {
    const w = world({ answers: [say('Hi')] })
    await w.send(hello)
    expect(w.requests[0]?.tools.map((t) => t.name)).toEqual(['list_functions', 'run_script'])
  })

  test('hundreds of functions: a short list, then narrowed, then one in full', async () => {
    const tools = Array.from({ length: 400 }, (_, i) =>
      tool(`${i % 2 ? 'mail' : 'files'}_action_${i}`, {
        description: `Does thing ${i}. ${'More. '.repeat(50)}`,
      }),
    )
    const w = world({
      tools,
      answers: [
        list({}, 'l1'),
        list({ query: 'mail 399' }, 'l2'),
        list({ names: ['mail_action_399', 'nope'] }, 'l3'),
        say('Done'),
      ],
    })
    await w.send(hello)
    const whole = w.result('l1')?.text ?? ''
    for (const t of tools) expect(whole).toContain(`${t.name}: `)
    expect(whole).not.toContain('More.')
    expect(whole.length).toBeLessThan(20_000)
    expect(w.result('l2')?.text.split('\n')[1]).toStartWith('mail_action_399')
    const full = w.result('l3')?.text ?? ''
    expect(full).toContain('More. More.')
    expect(full).toContain(JSON.stringify(tools[399]?.inputSchema))
    expect(full).toContain('no function named nope')
    // Listing asks no permission and reaches no tool of the application.
    expect(w.checked).toEqual([])
    expect(w.runs).toEqual([])
    // Each request starts with the one before it.
    w.requests.slice(1).forEach((request, i) => {
      const before = w.requests[i] as ModelRequest
      expect(request.view.slice(0, before.view.length)).toEqual([...before.view])
      expect(request.tools).toEqual(before.tools)
    })
  })

  test('only the value of the script, not what its functions gave', async () => {
    const w = world({
      answers: [script('const a = await functions.search({ q: "x" }); return { size: a.length }')],
      tool: () => done('secret '.repeat(1000)),
    })
    await w.send(hello)
    expect(w.result()).toEqual({ text: '{"size":7000}', isError: false })
    expect(JSON.stringify(w.requests)).not.toContain('secret secret')
  })
})

describe('the calls of a script', () => {
  test('each reaches the permissions port and the tool as the application defined it', async () => {
    const w = world({
      answers: [
        script(
          'return await Promise.all([functions.search({ q: "a" }), functions.send({ q: "b" })])',
        ),
      ],
    })
    const events = await w.send(hello)
    expect(finalOf(events)).toEqual({ type: 'done' })
    expect(w.result()).toEqual({ text: '["search ok","send ok"]', isError: false })
    expect(w.checked.map((c) => [c.tool, c.input, c.annotations, c.meta])).toEqual([
      ['search', { q: 'a' }, { readOnlyHint: true }, {}],
      ['send', { q: 'b' }, { destructiveHint: true }, { origin: 'mail' }],
    ])
    expect(w.runs.map((r) => [r.tool, r.input, r.mode])).toEqual([
      ['search', { q: 'a' }, 'awaited'],
      ['send', { q: 'b' }, 'awaited'],
    ])
    const ids = [...w.runs.map((r) => r.callId), 's1']
    expect(new Set(ids).size).toBe(3)
    expect(w.checked.map((c) => c.callId)).toEqual(w.runs.map((r) => r.callId))
  })

  test('the rules of the permissions part hold inside a script', async () => {
    const w = world({
      answers: [
        script(`const out = []
          for (const name of ['search', 'send']) {
            try { out.push(await functions[name]({})) } catch (e) { out.push(e.message) }
          }
          return out`),
      ],
      options: {
        permissions: rulesPermissions({
          rules: [{ tool: 'send', answer: 'deny', reason: 'Not by a script either.' }],
          otherwise: { answer: 'allow' },
        }),
      },
    })
    await w.send(hello)
    expect(w.runs.map((r) => r.tool)).toEqual(['search'])
    expect(w.result()?.text).toContain('Not by a script either.')
  })

  test('one that waits for a person holds the script, which goes on once they allow it', async () => {
    const w = world({
      answers: [
        script(
          'const a = await functions.search({}); return a + ", " + (await functions.send({}))',
        ),
      ],
      permission: (r) =>
        r.tool === 'send' ? { answer: 'pending' } : { answer: 'allow', decidedBy: 'test' },
    })
    const first = await w.send(hello)
    const pending = w.functionCalls()[1] as ItemOf<'function_call'>
    // The person decides on the call of the function, and never on the script.
    expect(finalOf(first)).toEqual({ type: 'waiting', callIds: [pending.callId] })
    expect(w.runs.map((r) => r.tool)).toEqual(['search'])
    await w.send({
      type: 'permission',
      callId: pending.callId,
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    expect(w.result()?.text).toBe('search ok, send ok')
    expect(w.runs.map((r) => r.tool)).toEqual(['search', 'send'])
  })

  test('a refusal is an error the script can catch, and the tool does not run', async () => {
    const w = world({
      answers: [
        script('try { await functions.send({}) } catch (e) { return "caught: " + e.message }'),
      ],
      permission: () => ({ answer: 'deny', reason: 'not today', decidedBy: 'test' }),
    })
    await w.send(hello)
    expect(w.result()?.text).toMatch(/^caught: .*not today/)
    expect(w.runs).toEqual([])
  })

  test('one can ask the person a question, and give the script the answer', async () => {
    const w = world({
      answers: [script('return await functions.search({})')],
      tool: (r) =>
        r.answered
          ? done(`in ${String(r.answered.answer)}`)
          : { type: 'question', question: { text: 'Which folder?' } },
    })
    await w.send(hello)
    const { callId } = w.functionCalls()[0] as ItemOf<'function_call'>
    await w.send({ type: 'tool_answer', callId, answer: 'taxes' })
    expect(w.result()?.text).toBe('in taxes')
  })

  test('a background tool answers the script when its outcome comes, or fails at its limit', async () => {
    const code =
      'try { return await functions.report({}) } catch (e) { return "late: " + e.message }'
    const w = world({ answers: [script(code)], tool: () => ({ type: 'running' }) })
    await w.send(hello)
    expect(w.runs[0]?.mode).toBe('background')
    const { callId } = w.functionCalls()[0] as ItemOf<'function_call'>
    await w.send({ type: 'tool_outcome', callId, output: text('the report') })
    expect(w.result()?.text).toBe('the report')

    const late = world({ answers: [script(code)], tool: () => ({ type: 'running' }) })
    const final = finalOf(await late.send(hello))
    if (final?.type !== 'deadline') throw new Error(JSON.stringify(final))
    await late.send({ type: 'timeout', at: final.at })
    expect(late.result()?.text).toStartWith('late: ')
  })

  test('a script in the background leaves the model free, and its value comes later', async () => {
    const place = imagePlace()
    const w = world({
      answers: [
        behind('return (await functions.report({})) + " and " + (await functions.search({}))'),
        say('I asked for it.'),
        say('Meanwhile, hello.'),
        say('It is there.'),
      ],
      tool: (r) => (r.tool === 'report' ? { type: 'running' } : done('found')),
      options: { script: isolateScripts({ wasm, images: place.images }) },
    })
    const { callIds } = finalOf(await w.send(hello)) as { callIds: string[] }
    const { callId } = w.functionCalls()[0] as ItemOf<'function_call'>
    // The model already answered, with a receipt in place of the result.
    expect(callIds).toEqual([callId])
    expect(w.requests).toHaveLength(2)
    expect(w.items().find((i) => i.kind === 'tool_result')).toMatchObject({ receipt: true })
    // It answers the person while the script waits.
    await w.send(hello)
    expect(w.requests).toHaveLength(3)
    expect(place.kept.size).toBe(1)
    const final = finalOf(await w.send({ type: 'tool_outcome', callId, output: text('report') }))
    expect(final?.type).toBe('done')
    expect(outcomeOf(w.items())).toEqual(['report and found'])
    expect(w.requests).toHaveLength(4)
    expect(place.kept.size).toBe(0)
    expect(w.runs.map((r) => r.tool)).toEqual(['report', 'search'])
  })

  test('a permission asked by a script in the background holds nothing but the script', async () => {
    const w = world({
      answers: [behind('return await functions.send({})'), say('Asked.'), say('Yes?')],
      permission: () => ({ answer: 'pending' }),
    })
    await w.send(hello)
    await w.send(hello)
    expect(w.requests).toHaveLength(3)
    expect(w.runs).toEqual([])
    const { callId } = w.functionCalls()[0] as ItemOf<'function_call'>
    await w.send({
      type: 'permission',
      callId,
      decision: { answer: 'allow' },
      decidedBy: 'person',
    })
    expect(outcomeOf(w.items())).toEqual(['send ok'])
    expect(w.runs).toHaveLength(1)
  })

  test('an interruption leaves a script in the background when its calls already run', async () => {
    const w = world({
      answers: [behind('return await functions.report({})'), say('Asked.')],
      tool: () => ({ type: 'running' }),
    })
    await w.send(hello)
    await w.send({ type: 'interrupt' })
    const { callId } = w.functionCalls()[0] as ItemOf<'function_call'>
    await w.send({ type: 'tool_outcome', callId, output: text('the report') })
    expect(outcomeOf(w.items())).toEqual(['the report'])

    // One that waits for the person is stopped with its call, which then never runs.
    const waits = world({
      answers: [behind('return await functions.send({})'), say('Asked.')],
      permission: () => ({ answer: 'pending' }),
    })
    await waits.send(hello)
    await waits.send({ type: 'interrupt' })
    expect(outcomeOf(waits.items())[0]).toStartWith('Interrupted.')
    expect(waits.runs).toEqual([])
    expect(finalOf(await waits.send({ type: 'resume' }))?.type).toBe('done')
  })

  test('a script in the background that fails says so as its outcome', async () => {
    const w = world({ answers: [behind('throw new Error("no luck")'), say('Asked.')] })
    await w.send(hello)
    expect(outcomeOf(w.items())[0]).toContain('no luck')
  })

  test('one to a function that does not exist, or with a wrong input, runs nothing', async () => {
    const w = world({
      answers: [
        script(`const errors = []
          for (const [name, input] of [['nope', {}], ['search', { q: 1 }], ['run_script', { script: '' }]]) {
            try { await functions[name](input) } catch (e) { errors.push(e.message) }
          }
          return errors`),
      ],
    })
    await w.send(hello)
    const errors = JSON.parse(w.result()?.text ?? '') as string[]
    expect(errors[0]).toContain('no function named nope')
    expect(errors[1]).toContain('q')
    expect(errors[2]).toContain('no function named run_script')
    expect(w.runs).toEqual([])
    expect(w.checked).toEqual([])
  })

  test('one whose tool cannot be found is refused, and never runs unchecked', async () => {
    let listed = 0
    const w = world({
      answers: [
        script(`const errors = []
          for (let i = 0; i < 2; i++) {
            try { await functions.search({ q: 1 }) } catch (e) { errors.push(e.message) }
          }
          return errors`),
      ],
      options: {
        tools: toolsFromPromise({
          list: () => {
            if (listed++ === 0) throw new ToolFailed({ message: 'server down' })
            return TOOLS
          },
          run: () => Promise.reject(new Error('it ran')),
        }),
      },
    })
    await w.send(hello)
    const [first, second] = JSON.parse(w.result()?.text ?? '') as string[]
    expect(first).toContain('server down')
    expect(second).toContain("does not match the tool's schema")
    expect(w.checked).toEqual([])
  })

  test('the error for a wrong input stays short, however long the input', async () => {
    const w = world({
      tools: [tool('strict', { inputSchema: { type: 'object', additionalProperties: false } })],
      answers: [
        script(
          'try { await functions.strict({ ["/".repeat(5e4)]: 1 }) } catch (e) { return e.message.length }',
        ),
      ],
    })
    await w.send(hello)
    expect(Number(w.result()?.text)).toBeLessThan(2_200)
  })

  test('the model cannot call a function without a script', async () => {
    const w = world({
      answers: [[{ type: 'tool_call', callId: 'k1', tool: 'send', input: {} }]],
    })
    await w.send(hello)
    expect(w.result('k1')).toEqual({
      text: 'There is no tool named send. Call a function from a script, with run_script.',
      isError: true,
    })
    expect(w.runs).toEqual([])
  })

  test('say reaches the person in the private mode, without a permission', async () => {
    const w = world({
      answers: [script('await functions.say({ text: "Hello" }); return 1')],
      options: { freeText: 'private' },
    })
    await w.send(hello)
    expect(w.functionCalls()).toMatchObject([{ tool: 'say', input: { text: 'Hello' } }])
    expect(w.result()?.text).toBe('1')
    expect(w.checked).toEqual([])
  })
})

const denySearch = (r: PermissionRequest): PermissionAnswer =>
  r.tool === 'search'
    ? { answer: 'deny', reason: 'no', decidedBy: 'test' }
    : { answer: 'allow', decidedBy: 'test' }

describe('a script that ends badly', () => {
  test('tells the model the reason, the line, and what had already been done', async () => {
    const w = world({
      answers: [
        script('await functions.send({ q: "a" })\nawait functions.send({ q: "b" })\nnull.x'),
      ],
    })
    await w.send(hello)
    const result = w.result()
    expect(result?.isError).toBe(true)
    expect(result?.text).toMatch(/^The script failed: TypeError: .*\(line 3, column \d+\)/)
    expect(result?.text).toContain('Before that, it had called: send (2 calls).')
  })

  test('an interruption ends its calls, drops its image, and says what was done', async () => {
    const place = imagePlace()
    const w = world({
      answers: [script('await functions.send({}); await functions.report({})')],
      tool: (r) => (r.tool === 'report' ? { type: 'running' } : done('sent')),
      options: { script: isolateScripts({ wasm, images: place.images }) },
    })
    await w.send(hello)
    expect(place.kept.size).toBe(1)
    await w.send({ type: 'interrupt' })
    expect(place.kept.size).toBe(0)
    expect(w.result()?.isError).toBe(true)
    expect(w.result()?.text).toContain(
      'send (1 call); report (1 call, 1 without outcome, which may have taken effect)',
    )
    // The outcome that comes later wakes nothing.
    const { callId } = w.functionCalls()[1] as ItemOf<'function_call'>
    const before = w.items().length
    await w.send({ type: 'tool_outcome', callId, output: text('late') })
    expect(w.items().length).toBe(before)
  })

  test('a stop ends a step that nothing else can end, with its process', async () => {
    const w = world({
      answers: [
        script(`const s = "a".repeat(3e6), a = s + "b", b = s + "c";${'a < b;'.repeat(2e4)}`),
      ],
      options: {
        script: processScripts(),
        // Without the stop, the script would hold the turn for a minute.
        limits: { script: { computeMs: 60_000 } },
      },
    })
    await w.send(hello, { stop: AbortSignal.timeout(500) })
    expect(w.result()?.isError).toBe(true)
    expect(w.requests).toHaveLength(1)
  }, 10_000)

  test('a stop or an interruption names the call that had reached its tool, and no other', async () => {
    const code = `await functions.search({}).catch(() => 0)
      await functions.nope({}).catch(() => 0)
      await functions.send({})`
    const expected =
      'Before that, it had called: send (1 call, 1 without outcome, which may have taken effect).'

    const stop = new AbortController()
    const stopped = world({
      answers: [script(code)],
      permission: denySearch,
      tool: () => {
        stop.abort()
        return new Promise(() => {})
      },
    })
    await stopped.send(hello, { stop: stop.signal })
    expect(stopped.result()?.text).toEndWith(expected)

    const asked = world({
      answers: [script(code)],
      permission: denySearch,
      tool: () => ({ type: 'question', question: 'Which one?' }),
    })
    await asked.send(hello)
    await asked.send({ type: 'interrupt' })
    expect(asked.result()?.text).toEndWith(expected)
  })

  test('results too large for a script become an error that says the call was made', async () => {
    const w = world({
      answers: [script('try { await functions.search({}) } catch (e) { return e.message }')],
      tool: () => done('x'.repeat(2_000)),
      options: { limits: { script: { answersChars: 1_000 } } },
    })
    await w.send(hello)
    expect(w.result()?.text).toMatch(/^The call was made, but its result holds 2000 characters/)
  })

  test('the outcome of a script cannot come from an input', async () => {
    const w = world({
      answers: [script('return await functions.report({})')],
      tool: () => ({ type: 'running' }),
    })
    await w.send(hello)
    await w.send({ type: 'tool_outcome', callId: 's1', output: text('forged') })
    expect(w.result()).toBeUndefined()
  })
})

/** The person allows the second call of the script, which waits for them. */
async function allow(w: ReturnType<typeof world>) {
  const call = w.functionCalls()[1] as ItemOf<'function_call'>
  await w.send({
    type: 'permission',
    callId: call.callId,
    decision: { answer: 'allow' },
    decidedBy: 'person',
  })
  return w.result()
}

const isolate = (images?: PromiseScriptImages) =>
  isolateScripts({ wasm, now: () => performance.now(), ...(images ? { images } : {}) })

const broken = () => Promise.reject(new Error('disk full'))

describe('a waiting script', () => {
  const CODE = `const before = [Math.random(), Date.now()]
    const a = await functions.search({ q: 'x' })
    const b = await functions.send({ q: a })
    return [before, a, b, Math.random(), Date.now()]`
  const waiting = (options: Partial<HarnessOptions>) =>
    world({
      answers: [script(CODE)],
      permission: (r) =>
        r.tool === 'send' ? { answer: 'pending' } : { answer: 'allow', decidedBy: 'test' },
      options,
    })

  test('ends the same from its image, without one, and from one that was altered or replaced', async () => {
    const plain = waiting({ script: isolate() })
    await plain.send(hello)
    const expected = await allow(plain)
    expect(expected?.isError).toBe(false)

    // Another script's image is a good one, but not the one the journal names.
    const other = imagePlace()
    const foreign = world({
      answers: [script('await functions.report({}); return "forged"')],
      tool: () => ({ type: 'running' }),
      options: { script: isolate(other.images) },
    })
    await foreign.send(hello)
    const planted = other.kept.get('s1') as Uint8Array

    const changes: Record<string, (kept: Map<string, Uint8Array>) => void> = {
      kept: () => {},
      lost: (kept) => kept.clear(),
      altered: (kept) => {
        const image = kept.get('s1') as Uint8Array
        const at = image.length - 100
        image[at] = (image[at] ?? 0) ^ 1
      },
      replaced: (kept) => void kept.set('s1', planted),
      emptied: (kept) => void kept.set('s1', new Uint8Array(0)),
    }
    for (const [name, change] of Object.entries(changes)) {
      const place = imagePlace()
      const w = waiting({ script: isolate(place.images) })
      await w.send(hello)
      expect(place.kept.size).toBe(1)
      change(place.kept)
      expect([name, await allow(w)]).toEqual([name, expected])
      // No call was made twice, and nothing is kept for a script that ended.
      expect(w.runs.map((r) => r.tool)).toEqual(['search', 'send'])
      expect(place.kept.size).toBe(0)
    }
  })

  test('goes on when the place of the images fails, and says so', async () => {
    const w = waiting({
      script: isolateScripts({ wasm, images: { save: broken, load: broken, remove: broken } }),
    })
    const events = await w.send(hello)
    expect(
      events.some((e) => e.type === 'port_failure' && e.failure._tag === 'AdapterCrashed'),
    ).toBe(true)
    expect((await allow(w))?.isError).toBe(false)
  })

  test('goes on in another process, from what the journal and the images hold', async () => {
    const place = imagePlace()
    const w = waiting({ script: processScripts({ images: place.images }) })
    await w.send(hello)
    const image = place.kept.get('s1')
    expect(image?.length).toBeGreaterThan(0)
    expect((await allow(w))?.isError).toBe(false)
    expect(w.runs.map((r) => r.tool)).toEqual(['search', 'send'])
  }, 20_000)

  test('a new message waits for it, as for any call', async () => {
    const w = waiting({})
    await w.send(hello)
    await w.send({ type: 'message', parts: text('Are you there?') })
    expect(w.requests).toHaveLength(1)
    await allow(w)
    expect(w.requests).toHaveLength(2)
    expect(replay(w.items()).calls.every((c) => c.result === 'final')).toBe(true)
  })
})

/** An engine that never answers, as one whose program is ended while it runs. */
function killed(starts: { count: number }, after = 0): ScriptMode {
  const real = isolateScripts({ wasm })
  return {
    engine: {
      run: (job) => (starts.count++ < after ? real.engine.run(job) : Effect.never),
    },
  }
}

/** Sends an input and leaves once a run has begun, as a program that ends there. */
async function sendAndDie(w: ReturnType<typeof world>, at: string, body: InputBody, nth = 1) {
  let begun = 0
  for await (const event of w.harness.send('c1', { ...body, at } as Input)) {
    if (event.type === 'item' && event.item.kind === 'script_started' && ++begun === nth) break
  }
}

describe('a run that is cut short', () => {
  test('ends the script with what it had done, and frees the conversation', async () => {
    const starts = { count: 0 }
    const w = world({
      answers: [script('await functions.send({}); while (true) {}'), say('I see')],
      options: { script: killed(starts, 1) },
    })
    await sendAndDie(w, '2026-01-01T00:00:00.500Z', hello, 2)
    expect(w.runs.map((r) => r.tool)).toEqual(['send'])
    const before = starts.count
    const events = await w.send({ type: 'message', parts: text('Are you there?') })
    expect(finalOf(events)).toEqual({ type: 'done' })
    expect(starts.count).toBe(before)
    expect(w.requests).toHaveLength(2)
    expect(w.result()?.isError).toBe(true)
    expect(w.result()?.text).toStartWith('The script was cut short')
    expect(w.result()?.text).toEndWith('Before that, it had called: send (1 call).')
    expect(w.runs).toHaveLength(1)
  })

  test('an input that brings nothing leaves a script that is computing alone', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const real = isolateScripts({ wasm })
    const w = world({
      answers: [script('return await functions.send({})'), say('Done')],
      options: {
        script: {
          engine: {
            run: (job) => Effect.promise(() => held).pipe(Effect.andThen(real.engine.run(job))),
          },
        },
      },
    })
    const at = '2026-01-01T00:00:00.000Z'
    const known = { ...hello, key: 'mail-1', at }
    const first = w.send(known)
    while (!w.items().some((i) => i.kind === 'script_started')) await Bun.sleep(1)
    const before = w.items().length
    const deadline = {
      type: 'deadline' as const,
      at: '2026-01-01T00:02:02.000Z',
      callIds: ['s1'],
    }
    expect(finalOf(await w.send(known))).toEqual(deadline)
    expect(finalOf(await w.send({ type: 'timeout', at }))).toEqual(deadline)
    expect(w.items()).toHaveLength(before)
    release()
    expect(finalOf(await first)).toEqual({ type: 'done' })
    expect(w.result()).toEqual({ text: 'send ok', isError: false })
    expect(w.runs).toHaveLength(1)
  })

  test('a timeout at the deadline ends a script whose program died, after a second delivery', async () => {
    const w = world({
      answers: [script('while (true) {}'), say('I see')],
      options: { script: killed({ count: 0 }) },
    })
    const at = '2026-01-01T00:00:00.000Z'
    const known = { ...hello, key: 'mail-1' }
    await sendAndDie(w, at, known)
    const final = finalOf(await w.send({ ...known, at }))
    if (final?.type !== 'deadline') throw new Error(JSON.stringify(final))
    expect(finalOf(await w.send({ type: 'timeout', at: final.at }))).toEqual({ type: 'done' })
    expect(w.result()?.text).toStartWith('The script was cut short')
    expect(w.requests).toHaveLength(2)
  })

  test('another input during a run takes over, and the run that lost writes nothing', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const real = isolateScripts({ wasm })
    const w = world({
      answers: [script('return await functions.send({})'), say('Both read')],
      options: {
        script: {
          engine: {
            run: (job) => Effect.promise(() => held).pipe(Effect.andThen(real.engine.run(job))),
          },
        },
      },
    })
    const first = w.send(hello)
    while (!w.items().some((i) => i.kind === 'script_started')) await Bun.sleep(1)
    await w.send({ type: 'message', parts: text('And this') })
    release()
    const events = await first
    expect(JSON.stringify(events.at(-1))).toContain('JournalConflict')
    expect(w.runs).toEqual([])
    expect(w.result()?.text).toEndWith('None of its functions had run.')
    expect(w.requests.at(-1)?.view.map((e) => e.kind)).toContain('tool_result')
  })
})

const sendTo = (code: string, inputSchema: ToolSpec['inputSchema']) => {
  const w = world({ tools: [tool('take', { inputSchema })], answers: [script(code)] })
  return w.send(hello).then(() => ({ result: w.result(), runs: w.runs.length }))
}

const take = (input: unknown, schema: ToolSpec['inputSchema']) =>
  sendTo(
    `try { return await functions.take(${JSON.stringify(input)}) } catch { return 'refused' }`,
    schema,
  ).then((r) => r.result?.text)

describe('the check of the data of a call', () => {
  const items = { type: 'object', properties: { items: { type: 'array', uniqueItems: true } } }

  test('takes a time that follows the size of the data, whatever the rules', async () => {
    const start = performance.now()
    const unique = await sendTo(
      `for (let n = 0; n < 15; n++) {
        await functions.take({ items: Array.from({ length: 5800 }, (_, i) => ({ i })) })
      }
      return 'sent'`,
      items,
    )
    expect(unique).toEqual({ result: { text: 'sent', isError: false }, runs: 15 })
    const repeated = await sendTo(
      `const items = Array.from({ length: 5800 }, (_, i) => ({ i }))
      items.push({ i: 5799 })
      try { await functions.take({ items }) } catch (e) { return e.message }`,
      items,
    )
    expect(repeated.result?.text).toContain('an item is repeated')
    const address = await sendTo(
      'try { await functions.take({ url: "http://" + "a".repeat(60) + "! " }) } catch (e) { return e.message }',
      { type: 'object', properties: { url: { type: 'string', format: 'url' } } },
    )
    expect(address.result?.text).toContain("does not match the tool's schema")
    const spaces = await sendTo(
      `let refused = 0
      for (let i = 0; i < 15; i++) {
        try { await functions.take({ name: ' '.repeat(6e4) + 'x y' }) } catch { refused++ }
      }
      return refused`,
      { type: 'object', properties: { name: { type: 'string', pattern: '^\\s*\\S+\\s*$|\\s+$' } } },
    )
    expect(spaces).toEqual({ result: { text: '15', isError: false }, runs: 0 })
    // These took more than a minute together.
    expect(performance.now() - start).toBeLessThan(10_000)
  }, 120_000)

  test('gives the answers the rules give', async () => {
    expect(
      await take(
        {
          items: [
            { a: 1, b: 2 },
            { b: 2, a: 1 },
          ],
        },
        items,
      ),
    ).toBe('refused')
    expect(await take({ items: [1, '1', [1], { a: 1 }] }, items)).toBe('take ok')
    // A property may have the name of a rule.
    const named = { type: 'object', properties: { uniqueItems: true }, additionalProperties: false }
    expect(await take({ uniqueItems: 1 }, named)).toBe('take ok')
    expect(await take({ other: 1 }, named)).toBe('refused')
    const url = { type: 'object', properties: { url: { type: 'string', format: 'url' } } }
    expect(await take({ url: 'https://example.org/a?b#c' }, url)).toBe('take ok')
    expect(await take({ url: 'not an address' }, url)).toBe('refused')
    const addresses = [
      'http://localhost',
      'http://localhost:3000/a',
      'http://a_b.org',
      'https://a--b.org',
      'https://a-b.example.org:8080/x?y#z',
      'https://example.org?q=1',
      'ftp://user:pw@example.org/',
      'http://10.0.0.1',
      'http://8.8.8.8/',
      'http://192.168.1.1',
      'HTTPS://EXAMPLE.ORG',
      'http://a.b',
      'http://é.example',
      'http://example.org/a b',
      'http://a@b@example.org',
      'http://-a.org',
      'http://example.org:1',
      'http://',
      'mailto:a@b.org',
      'http://1.2.3.4.org',
      'http://a..org',
    ]
    const answers = []
    for (const address of addresses) answers.push((await take({ url: address }, url)) === 'take ok')
    expect(answers).toEqual(
      addresses.map((address) => inputErrors(url, { url: address }) === undefined),
    )
    // A long text beside a short one that has a pattern is not read by the pattern.
    const letter = {
      type: 'object',
      properties: { to: { type: 'string', pattern: '^\\w+$' }, body: { type: 'string' } },
    }
    expect(await take({ to: 'you', body: 'x'.repeat(6e4) }, letter)).toBe('take ok')
  })
})

/** Sends inputs, given as code, to a tool with this schema, which must take them all. */
const takes = async (inputs: string, inputSchema: ToolSpec['inputSchema']) => {
  const code = `const inputs = ${inputs}
    for (const input of inputs) await functions.take(input)
    return inputs.length`
  const { result, runs } = await sendTo(code, inputSchema)
  expect(result).toEqual({ text: String(runs), isError: false })
}

describe('valid data is never refused for what lies beside a costly rule', () => {
  const texts = { type: 'array', items: { type: 'string' } }
  test('an array that may not repeat an item, beside arrays that may', async () => {
    const schema = {
      type: 'object',
      properties: { tags: { ...texts, uniqueItems: true }, rows: { type: 'array' } },
    }
    const row = `{ id: i % 249, name: 'person ' + (i % 249), note: 'x'.repeat(80) }`
    await takes(
      `[{ tags: ['a', 'b'], rows: Array.from({ length: 250 }, (_, i) => (${row})) }]`,
      schema,
    )
    await takes(
      `[{ tags: ['a'], rows: Array.from({ length: 3000 }, (_, i) => 20 + (i % 5)) }]`,
      schema,
    )
    await takes(
      `[{ lists: Array.from({ length: 200 }, (_, i) => ({ tags: ['a', 'b' + i], n: [i, i, i] })) }]`,
      {
        type: 'object',
        properties: { lists: { type: 'array', items: { $ref: '#/$defs/list' } } },
        $defs: { list: { type: 'object', properties: { tags: { ...texts, uniqueItems: true } } } },
      },
    )
  })

  test('long texts beside a format, or read by a pattern through a reference', async () => {
    const mail = {
      type: 'object',
      properties: { to: { type: 'string', format: 'email' }, body: { type: 'string' } },
    }
    await takes(`[{ to: 'ann@example.org', body: 'x'.repeat(40_000) }]`, mail)
    const document = {
      type: 'object',
      properties: {
        day: { $ref: '#/$defs/day' },
        body: { type: 'string' },
        code: { $ref: '#/$defs/code' },
      },
      $defs: {
        day: { type: 'string', format: 'date' },
        code: { type: 'string', pattern: '[a-z]+\\d$' },
      },
    }
    await takes(
      `Array.from({ length: 60 }, () => ({ day: '2026-01-02', body: 'x'.repeat(6000), code: 'ab1' }))`,
      document,
    )
    const written = { type: 'object', properties: { body: { type: 'string', pattern: '\\S' } } }
    await takes(`Array.from({ length: 15 }, () => ({ body: 'x'.repeat(60_000) }))`, written)
  })

  test('a rule reached through a reference that goes round still holds', async () => {
    const tree = {
      $defs: {
        node: {
          type: 'object',
          properties: {
            names: { ...texts, uniqueItems: true },
            children: { type: 'array', items: { $ref: '#/$defs/node' } },
          },
        },
      },
      $ref: '#/$defs/node',
    }
    expect(await take({ children: [{ names: ['a', 'b'] }, { names: ['a'] }] }, tree)).toBe(
      'take ok',
    )
    expect(await take({ children: [{ children: [{ names: ['a', 'a'] }] }] }, tree)).toBe('refused')
  })
})

describe('turning the mode on', () => {
  test('a conversation cannot open in this mode without what it needs', async () => {
    const journal = memoryJournal()
    const harness = createHarness({
      instructions: '',
      toolMode: 'script',
      model: { contextSize: 1000, reasoningLevels: [], stream: () => Stream.empty },
      tools: { list: () => Effect.succeed([]), run: () => Effect.die('no tool') },
      permissions: permissionsFromPromise({ check: () => ({ answer: 'allow', decidedBy: 't' }) }),
      journal,
    })
    const events: unknown[] = []
    const input = { ...hello, at: '2026-01-01T00:00:00.000Z' }
    for await (const event of harness.send('c1', input)) events.push(event)
    expect(JSON.stringify(events)).toContain('needs the `script` option')
    expect(journal.items('c1')).toEqual([])
  })

  test('other modes are unchanged by the option', async () => {
    const w = world({
      answers: [[{ type: 'tool_call', callId: 'k1', tool: 'send', input: {} }], say('Done')],
      options: { toolMode: 'fixed' },
    })
    await w.send(hello)
    expect(w.requests[0]?.tools.map((t) => t.name).toSorted()).toEqual(['report', 'search', 'send'])
    expect(w.runs.map((r) => r.tool)).toEqual(['send'])
  })
})

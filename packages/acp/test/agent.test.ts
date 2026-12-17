// The ACP agent end to end: a scripted editor talks to the agent in the same process, over a real
// harness with a scripted model and the in-memory journal.

import { describe, expect, test } from 'bun:test'

import * as acp from '@agentclientprotocol/sdk'
import {
  type AssistantPart,
  combineTools,
  createHarness,
  type Harness,
  type Item,
  memoryJournal,
  type ModelEvent,
  type ModelRequest,
  modelFromPromise,
  type PermissionAnswer,
  permissionsFromPromise,
  replay,
  type ToolSpec,
  type ToolsPort,
} from '@workers-intelligence-commons/harness'
import { askUserTools } from '@workers-intelligence-commons/question-tools'
import { runSuite, toolsConformance } from '@workers-intelligence-commons/testing'

import {
  acpAgent,
  type AcpSessions,
  type EditorCapabilities,
  editorOffers,
  type EditorRoutes,
  editorToolsPort,
} from '../src/index.ts'

// The application's own tools that the editor carries out: the SDK declares none.
const routes: EditorRoutes = {
  read_text_file: 'read_text_file',
  write_text_file: 'write_text_file',
  run_command: 'run_command',
}
const routedSpecs: ToolSpec[] = [
  {
    name: 'read_text_file',
    description: 'Read a text file.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    modes: ['awaited'],
  },
  {
    name: 'write_text_file',
    description: 'Write a text file.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    modes: ['awaited'],
  },
  {
    name: 'run_command',
    description: 'Run a command.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
      },
      required: ['command'],
    },
    modes: ['awaited'],
  },
]
const editorTools = (editor: EditorCapabilities) =>
  editorToolsPort(routedSpecs.filter((spec) => editorOffers(editor, routes[spec.name]!)))

type Script = (request: ModelRequest, n: number, signal: AbortSignal) => Promise<ModelEvent[]>

const parts = (...list: AssistantPart[]): ModelEvent[] =>
  list.map((part) => ({ type: 'part', part }))
const text = (t: string): AssistantPart => ({ type: 'text', text: t })
const call = (callId: string, tool: string, input: unknown): AssistantPart => ({
  type: 'tool_call',
  callId,
  tool,
  input,
})

/** The text of the last tool result the model was shown. */
const lastResult = (request: ModelRequest) => {
  const entry = request.view.findLast((e) => e.kind === 'tool_result')
  return entry && 'output' in entry
    ? entry.output.map((p) => (p.type === 'text' ? p.text : '')).join('')
    : undefined
}

type Setup = {
  script: Script
  permission?: (tool: string) => PermissionAnswer
  freeText?: 'direct' | 'private'
  client?: (app: acp.ClientApp) => acp.ClientApp
  capabilities?: acp.ClientCapabilities
  tools?: (editor: EditorCapabilities) => ToolsPort
  /** Reach the harness as a client of a remote hub would, instead of in this process. */
  remote?: boolean
}

/** A value as it comes out of the wire, after JSON. */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * A client of a hub that runs the harness elsewhere: every input and event crosses the wire as
 * JSON, and the state is rebuilt with the harness's own `replay` from the items the hub sends.
 */
function hubClient(hub: Harness, journal: ReturnType<typeof memoryJournal>): AcpSessions {
  return {
    async *send(conversationId, input) {
      for await (const event of hub.send(conversationId, wire(input))) yield wire(event)
    },
    replay: async (conversationId) => replay(wire(journal.items(conversationId))),
  }
}

const prompt = (ctx: acp.ClientContext, t: string) =>
  ctx.request('session/prompt', { sessionId: 'c1', prompt: [{ type: 'text', text: t }] })
const open = (ctx: acp.ClientContext) =>
  ctx.request('session/new', { cwd: '/work', mcpServers: [] })

function setup(options: Setup) {
  const journal = memoryJournal()
  const updates: acp.SessionUpdate[] = []
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  let calls = 0
  const agent = acpAgent({
    sessions: (editor) => {
      const harness = createHarness({
        model: modelFromPromise({
          contextSize: 100_000,
          reasoningLevels: [],
          stream: async function* (request, signal) {
            yield* await options.script(request, calls++, signal)
          },
        }),
        tools: options.tools?.(editor) ?? combineTools(editorTools(editor), askUserTools),
        permissions: permissionsFromPromise({
          check: (request) =>
            options.permission?.(request.tool) ?? { answer: 'allow', decidedBy: 'test' },
        }),
        journal,
        ...(options.freeText ? { freeText: options.freeText } : {}),
      })
      return options.remote ? hubClient(harness, journal) : harness
    },
    editorRoutes: routes,
    now: () => new Date((clock += 1000)).toISOString(),
    newConversationId: () => 'c1',
  })
  const client = (options.client ?? ((app) => app))(
    acp.client().onNotification('session/update', ({ params }) => {
      updates.push(params.update)
    }),
  )
  const run = <T>(op: (editor: acp.ClientContext) => Promise<T>) =>
    client.connectWith(agent, async (ctx) => {
      await ctx.request('initialize', {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: options.capabilities ?? {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
      })
      return op(ctx)
    })
  return { journal, updates, run, prompt, open, items: () => journal.items('c1') }
}

const kinds = (items: Item[]) => items.map((i) => i.kind)

describe('a prompt', () => {
  test('streams the answer and ends the turn', async () => {
    const s = setup({
      script: async () => [
        { type: 'text_delta', text: 'Hel' },
        { type: 'text_delta', text: 'lo' },
        ...parts(text('Hello')),
      ],
    })
    const response = await s.run(async (ctx) => {
      expect((await s.open(ctx)).sessionId).toBe('c1')
      return s.prompt(ctx, 'Hi')
    })
    expect(response.stopReason).toBe('end_turn')
    expect(s.updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } },
    ])
    expect(kinds(s.items())).toEqual(['opened', 'context', 'message', 'text'])
  })

  test('works the same over a client of a remote hub', async () => {
    const s = setup({
      remote: true,
      permission: () => ({ answer: 'pending' }),
      script: async (_r, n) =>
        n === 0 ? parts(call('k1', 'write_text_file', { path: 'a.txt', content: 'x' })) : [],
      client: (app) =>
        app
          .onRequest('session/request_permission', () => ({
            outcome: { outcome: 'selected', optionId: 'allow' },
          }))
          .onRequest('fs/write_text_file', () => ({})),
    })
    const response = await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Write')))
    expect(response.stopReason).toBe('end_turn')
    expect(s.items().find((i) => i.kind === 'tool_result')).toMatchObject({
      output: [{ type: 'text', text: 'Written: /work/a.txt' }],
    })
  })

  test('the model learns the editor’s working folder without a model call of its own', async () => {
    const requests: ModelRequest[] = []
    const s = setup({ script: async (request) => (requests.push(request), parts(text('Hello'))) })
    await s.run(async (ctx) => {
      await s.open(ctx)
      expect(kinds(s.items())).toEqual(['opened', 'context'])
      expect(requests).toHaveLength(0)
      return s.prompt(ctx, 'Hi')
    })
    expect(requests[0]?.view.map((e) => e.kind)).toEqual(['context', 'message'])
    expect(requests[0]?.view[0]).toMatchObject({
      parts: [{ type: 'text', text: "The editor's working folder is /work." }],
    })
  })

  test('shows a text the model did not stream', async () => {
    const s = setup({ script: async () => parts(text('Whole')) })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Hi')))
    expect(s.updates).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Whole' } },
    ])
  })

  test('in the private mode, only what the agent says reaches the person', async () => {
    const s = setup({
      freeText: 'private',
      script: async (_r, n) =>
        n === 0 ? parts(text('thinking'), call('k1', 'say', { text: 'Hi there' })) : [],
    })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Hi')))
    expect(s.updates).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi there' } },
    ])
  })
})

describe('tools routed to the editor', () => {
  test('a file is read through the editor and its content goes back to the model', async () => {
    const reads: acp.ReadTextFileRequest[] = []
    const s = setup({
      script: async (request, n) =>
        n === 0
          ? parts(call('k1', 'read_text_file', { path: 'a.txt' }))
          : parts(text(`got ${lastResult(request)}`)),
      client: (app) =>
        app.onRequest('fs/read_text_file', ({ params }) => {
          reads.push(params)
          return { content: 'file body' }
        }),
    })
    const response = await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Read it')))
    expect(response.stopReason).toBe('end_turn')
    expect(reads).toEqual([{ sessionId: 'c1', path: '/work/a.txt' }])
    expect(s.items().at(-1)).toMatchObject({ kind: 'text', text: 'got file body' })
    const statuses = s.updates.flatMap((u) =>
      u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update' ? [u.status] : [],
    )
    expect(statuses).toEqual(['pending', 'in_progress', 'in_progress', 'completed'])
  })

  test('an editor failure becomes an error the model reads', async () => {
    const s = setup({
      script: async (request, n) =>
        n === 0
          ? parts(call('k1', 'write_text_file', { path: '/x', content: 'y' }))
          : parts(text(String(lastResult(request)))),
      client: (app) =>
        app.onRequest('fs/write_text_file', () => {
          throw acp.RequestError.internalError(undefined, 'disk full')
        }),
    })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Write')))
    const result = s.items().find((i) => i.kind === 'tool_result')
    expect(result).toMatchObject({ isError: true })
  })

  test('a command runs in an editor terminal', async () => {
    const released: string[] = []
    const s = setup({
      script: async (request, n) =>
        n === 0
          ? parts(call('k1', 'run_command', { command: 'ls', args: ['-a'] }))
          : parts(text(String(lastResult(request)))),
      client: (app) =>
        app
          .onRequest('terminal/create', ({ params }) => {
            expect(params).toMatchObject({ command: 'ls', args: ['-a'], cwd: '/work' })
            return { terminalId: 't1' }
          })
          .onRequest('terminal/wait_for_exit', () => ({ exitCode: 0 }))
          .onRequest('terminal/output', () => ({ output: 'a b', truncated: false }))
          .onRequest('terminal/release', ({ params }) => {
            released.push(params.terminalId)
            return {}
          }),
    })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'List')))
    expect(released).toEqual(['t1'])
    expect(s.items().at(-1)).toMatchObject({ kind: 'text', text: 'a b\n[exit code: 0]' })
  })

  test('the application offers only the routed tools the editor can run', async () => {
    let offered: string[] = []
    const s = setup({
      capabilities: { fs: { readTextFile: true } },
      script: async (request) => {
        offered = request.tools.map((t) => t.name)
        return parts(text('ok'))
      },
    })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Hi')))
    expect(offered).toEqual(['read_text_file', 'ask_user'])
  })
})

/** What the application is told of the editor, once the editor sends `initialize` with `params`. */
async function toldOf(params: Partial<acp.InitializeRequest>) {
  let told: unknown[] = []
  const agent = acpAgent({
    sessions: (...given) => {
      told = given
      return { send: async function* () {}, replay: async () => replay([]) }
    },
    now: () => '2026-01-01T00:00:00.000Z',
    newConversationId: () => 'c1',
  })
  await acp
    .client()
    .connectWith(agent, (ctx) =>
      ctx.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, ...params }),
    )
  return told
}

describe('the editor', () => {
  test('the application learns the name and version the editor gives for itself', async () => {
    const told = await toldOf({
      clientCapabilities: { fs: { readTextFile: true } },
      clientInfo: { name: 'Zed', title: 'Zed Editor', version: '1.0.0' },
    })
    expect(told).toEqual([
      { readTextFile: true, writeTextFile: false, terminal: false, forms: false },
      { name: 'Zed', version: '1.0.0' },
    ])
  })

  test('an editor that gives no information about itself is told as none', async () => {
    const told = await toldOf({})
    expect(told[1]).toBeUndefined()
  })
})

/** An editor that answers every permission request with `optionId`. */
const refused = (optionId: string) =>
  setup({
    permission: () => ({ answer: 'pending' }),
    script: async (request, n) =>
      n === 0
        ? parts(call('k1', 'write_text_file', { path: '/x', content: 'y' }))
        : parts(text(String(lastResult(request)))),
    client: (app) =>
      app
        .onRequest('session/request_permission', ({ params }) => {
          expect(params.toolCall.toolCallId).toBe('k1')
          return { outcome: { outcome: 'selected', optionId } }
        })
        .onRequest('fs/write_text_file', () => ({})),
  })

describe('permissions', () => {
  test('a pending permission is asked of the editor, and a refusal reaches the model', async () => {
    const s = refused('reject')
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Write')))
    expect(s.items().find((i) => i.kind === 'permission' && i.answer === 'deny')).toMatchObject({
      decidedBy: 'editor',
    })
    expect(s.items().at(-1)).toMatchObject({
      kind: 'text',
      text: 'Permission denied: The person refused in the editor.',
    })
  })

  test('an allowed call then runs on the editor', async () => {
    const s = refused('allow')
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Write')))
    expect(s.items().at(-1)).toMatchObject({ kind: 'text', text: 'Written: /x' })
  })
})

describe('questions', () => {
  test('a yes-or-no question is asked as a permission request', async () => {
    const s = setup({
      script: async (request, n) =>
        n === 0
          ? parts(call('k1', 'ask_user', { kind: 'confirm', question: 'Go?' }))
          : parts(text(String(lastResult(request)))),
      client: (app) =>
        app.onRequest('session/request_permission', () => ({
          outcome: { outcome: 'selected', optionId: 'yes' },
        })),
    })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Ask')))
    expect(s.items().at(-1)).toMatchObject({ kind: 'text', text: 'Yes.' })
  })

  test('without forms, a free-text question ends in an error the model reads', async () => {
    const s = setup({
      script: async (request, n) =>
        n === 0
          ? parts(call('k1', 'ask_user', { kind: 'text', question: 'Name?' }))
          : parts(text(String(lastResult(request)))),
    })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Ask')))
    expect(s.items().at(-1)).toMatchObject({
      kind: 'text',
      text: 'The editor cannot show this kind of question.',
    })
  })
})

describe('cancel', () => {
  test('interrupts the model and ends the turn as cancelled', async () => {
    const streaming = Promise.withResolvers<void>()
    const s = setup({
      script: (_r, _n, signal) =>
        new Promise((_resolve, reject) => {
          streaming.resolve()
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    })
    const response = await s.run(async (ctx) => {
      await s.open(ctx)
      const pending = s.prompt(ctx, 'Hi')
      await streaming.promise
      await ctx.notify('session/cancel', { sessionId: 'c1' })
      return pending
    })
    expect(response.stopReason).toBe('cancelled')
    expect(kinds(s.items())).toEqual(['opened', 'context', 'message', 'interrupted'])
  })

  test('a cancelled permission request interrupts the waiting call', async () => {
    const s = setup({
      permission: () => ({ answer: 'pending' }),
      script: async () => parts(call('k1', 'write_text_file', { path: '/x', content: 'y' })),
      client: (app) =>
        app.onRequest('session/request_permission', () => ({ outcome: { outcome: 'cancelled' } })),
    })
    const response = await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Write')))
    expect(response.stopReason).toBe('cancelled')
    expect(s.items().at(-1)?.kind).toBe('interrupted')
    expect(s.items().find((i) => i.kind === 'tool_result')).toMatchObject({ isError: true })
  })
})

describe('load', () => {
  test('replays the conversation to the editor', async () => {
    const s = setup({ script: async () => parts(text('Hello')) })
    await s.run(async (ctx) => (await s.open(ctx), s.prompt(ctx, 'Hi')))
    s.updates.length = 0
    await s.run((ctx) =>
      ctx.request('session/load', { sessionId: 'c1', cwd: '/work', mcpServers: [] }),
    )
    expect(s.updates).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hi' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } },
    ])
    // The same folder is not told twice; another one is.
    expect(s.items().filter((i) => i.kind === 'context')).toHaveLength(1)
    await s.run((ctx) =>
      ctx.request('session/load', { sessionId: 'c1', cwd: '/elsewhere', mcpServers: [] }),
    )
    expect(s.items().findLast((i) => i.kind === 'context')).toMatchObject({
      parts: [{ type: 'text', text: "The editor's working folder is /elsewhere." }],
    })
  })

  test('an unknown conversation is not found', async () => {
    const s = setup({ script: async () => [] })
    const loaded = s.run((ctx) =>
      ctx.request('session/load', { sessionId: 'nope', cwd: '/work', mcpServers: [] }),
    )
    await expect(loaded).rejects.toThrow()
  })
})

runSuite(
  toolsConformance('editorToolsPort', () => ({
    tools: editorToolsPort(routedSpecs),
    call: { tool: 'read_text_file', input: { path: 'a.txt' } },
  })),
  { describe, test },
)

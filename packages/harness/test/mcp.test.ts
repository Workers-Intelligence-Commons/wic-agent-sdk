// MCP connections against a small server that answers JSON-RPC over the Streamable HTTP transport,
// reached only through the `fetch` the test gives, the way an application adds its credentials.

import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { listedTools, type ToolRequest, type ToolRun } from '@workers-intelligence-commons/harness'
import { InMemoryTransport } from '@modelcontextprotocol/client'
import {
  annotations,
  connectMcp,
  isMcpQuestion,
  toParts,
} from '@workers-intelligence-commons/harness/mcp'
import { runSuite, toolsConformance } from '@workers-intelligence-commons/testing'

type Rpc = {
  jsonrpc: '2.0'
  id?: number | string
  method: string
  params?: Record<string, unknown>
}

const TOOLS = [
  {
    name: 'search',
    description: 'Searches the notes.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  { name: 'delete', description: 'Deletes a note.', inputSchema: { type: 'object' } },
]

/** A server that refuses any request without the key, as a real one behind OAuth would. */
function fakeServer(seen: Rpc[], key: string) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers)
    if (headers.get('authorization') !== `Bearer ${key}`) return new Response(null, { status: 401 })
    if ((init?.method ?? 'GET') !== 'POST') return new Response(null, { status: 405 })
    const rpc = JSON.parse(String(init?.body)) as Rpc
    seen.push(rpc)
    if (rpc.id === undefined) return new Response(null, { status: 202 })
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: '2.0', id: rpc.id, result }, { headers: { 'mcp-session-id': 's1' } })
    switch (rpc.method) {
      case 'initialize':
        return reply({
          protocolVersion: rpc.params?.['protocolVersion'],
          capabilities: { tools: {} },
          serverInfo: { name: 'notes', version: '1.0.0' },
        })
      case 'tools/list':
        return reply({ tools: TOOLS })
      case 'tools/call': {
        const args = rpc.params?.['arguments'] as { query?: string }
        if (rpc.params?.['name'] === 'delete') {
          return reply({ content: [{ type: 'text', text: 'not allowed' }], isError: true })
        }
        return reply({ content: [{ type: 'text', text: `found ${args.query}` }] })
      }
      default:
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32601, message: 'unknown' },
        })
    }
  }
}

const request = (tool: string, input: unknown): ToolRequest => ({
  conversationId: 'c1',
  callId: 'k1',
  tool,
  input,
  mode: 'awaited',
  at: '2026-01-01T00:00:00.000Z',
})

const WHICH_FOLDER = {
  message: 'Which folder?',
  mode: 'form',
  schema: { type: 'object', properties: { folder: { type: 'string' } } },
} as const
const TAXES = { action: 'accept', content: { folder: 'taxes' } } as const

/** The request run again with the answers to the question a run returned. */
const answering = (run: ToolRun, answer: unknown): ToolRequest => {
  if (run.type !== 'question') throw new Error(`expected a question, got ${JSON.stringify(run)}`)
  return {
    ...request('files__save', {}),
    answered: { question: run.question, state: run.state, answer },
  }
}

/**
 * A server whose one tool asks the person which folder to save in. A 2025 server asks through a
 * request on the connection while the call runs; a 2026 server answers the call with
 * `input_required` and gets the answer on a new call.
 */
function folderServer(era: '2025' | '2026') {
  const [client, server] = InMemoryTransport.createLinkedPair()
  const seen: Rpc[] = []
  let answered: ((result: { content?: { folder?: string } }) => void) | undefined
  // A 2026 server names the kind of every result.
  const reply = (id: Rpc['id'], result: Record<string, unknown>) =>
    void server.send({
      jsonrpc: '2.0',
      id: id ?? 0,
      result: era === '2026' ? { resultType: 'complete', ...result } : result,
    })
  const unknown = (id: Rpc['id']) =>
    void server.send({ jsonrpc: '2.0', id: id ?? 0, error: { code: -32601, message: 'unknown' } })
  const elicitation = {
    mode: 'form',
    message: 'Which folder?',
    requestedSchema: { type: 'object', properties: { folder: { type: 'string' } } },
  }
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  server.onmessage = (message) => {
    const rpc = message as Rpc & { result?: { content?: { folder?: string } } }
    if (rpc.method === undefined) return answered?.(rpc.result ?? {})
    seen.push(rpc)
    if (rpc.id === undefined) return
    switch (rpc.method) {
      case 'server/discover':
        if (era === '2025') return unknown(rpc.id)
        return reply(rpc.id, {
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
          serverInfo: { name: 'files', version: '1.0.0' },
        })
      case 'initialize':
        return reply(rpc.id, {
          protocolVersion: rpc.params?.['protocolVersion'],
          capabilities: { tools: {} },
          serverInfo: { name: 'files', version: '1.0.0' },
        })
      case 'tools/list':
        return reply(rpc.id, {
          tools: [{ name: 'save', inputSchema: { type: 'object' } }],
          ...(era === '2026' ? { ttlMs: 0, cacheScope: 'private' } : {}),
        })
      case 'tools/call': {
        const saved = (folder: string | undefined) =>
          reply(rpc.id, { content: [{ type: 'text', text: `saved in ${folder ?? 'nothing'}` }] })
        if (era === '2026') {
          const responses = rpc.params?.['inputResponses'] as
            | Record<string, { content?: { folder?: string } }>
            | undefined
          if (responses) return saved(responses['folder']?.content?.folder)
          return reply(rpc.id, {
            resultType: 'input_required',
            inputRequests: { folder: { method: 'elicitation/create', params: elicitation } },
            requestState: 'round-1',
          })
        }
        answered = (result) => saved(result.content?.folder)
        return void server.send({
          jsonrpc: '2.0',
          id: 'e1',
          method: 'elicitation/create',
          params: elicitation,
        })
      }
      default:
        return unknown(rpc.id)
    }
  }
  void server.start()
  return { transport: () => client, seen }
}

describe('MCP', () => {
  test('lists and calls the tools of a server through the fetch it is given', async () => {
    const seen: Rpc[] = []
    const server = fakeServer(seen, 'secret')
    const mcp = await connectMcp([
      {
        name: 'notes',
        url: 'https://notes.example/mcp',
        fetch: (input, init) => {
          const headers = new Headers(init?.headers)
          headers.set('authorization', 'Bearer secret')
          return server(input, { ...init, headers })
        },
        meta: { origin: 'mcp' },
        deny: ['nothing'],
      },
    ])
    try {
      const specs = listedTools(await Effect.runPromise(mcp.list('c1')))
      expect(specs.map((s) => s.name)).toEqual(['notes__search', 'notes__delete'])
      expect(specs[0]).toMatchObject({
        modes: ['awaited'],
        meta: { origin: 'mcp' },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      })
      expect(await Effect.runPromise(mcp.run(request('notes__search', { query: 'tax' })))).toEqual({
        type: 'done',
        output: [{ type: 'text', text: 'found tax' }],
      })
      expect(await Effect.runPromise(mcp.run(request('notes__delete', {})))).toEqual({
        type: 'done',
        output: [{ type: 'text', text: 'not allowed' }],
        isError: true,
      })
      expect(seen.find((r) => r.method === 'tools/call')?.params).toMatchObject({
        name: 'search',
        arguments: { query: 'tax' },
      })
    } finally {
      await mcp.close()
    }
  })

  test('a server that refuses the connection lists nothing, and its calls fail as values', async () => {
    const mcp = await connectMcp([
      {
        name: 'notes',
        url: 'https://notes.example/mcp',
        fetch: fakeServer([], 'secret'),
        allow: ['search'],
      },
    ])
    expect(await Effect.runPromise(mcp.list('c1'))).toEqual([])
    const failure = await Effect.runPromise(mcp.run(request('notes__search', {})).pipe(Effect.flip))
    expect(failure._tag).toBe('ToolFailed')
    await mcp.close()
  })

  test('a 2025 server’s question ends the run, and the answer reaches it on the open connection', async () => {
    const { transport, seen } = folderServer('2025')
    const mcp = await connectMcp([{ name: 'files', transport }], { questions: true })
    try {
      const asked = await Effect.runPromise(mcp.run(request('files__save', {})))
      expect(asked).toEqual({
        type: 'question',
        question: {
          type: 'mcp_elicitation',
          server: 'files',
          tool: 'save',
          requests: { e1: WHICH_FOLDER },
        },
        state: { via: 'connection' },
      })
      expect(isMcpQuestion(asked.type === 'question' ? asked.question : undefined)).toBe(true)
      const done = await Effect.runPromise(mcp.run(answering(asked, { e1: TAXES })))
      expect(done).toEqual({ type: 'done', output: [{ type: 'text', text: 'saved in taxes' }] })
      // The client told the server it can ask the person.
      const hello = seen.find((r) => r.method === 'initialize')
      expect(hello?.params?.['capabilities']).toMatchObject({ elicitation: { form: {} } })
    } finally {
      await mcp.close()
    }
  })

  test('the answer to a 2025 server whose connection closed fails the call as a value', async () => {
    const first = folderServer('2025')
    const mcp = await connectMcp([{ name: 'files', transport: first.transport }], {
      questions: true,
    })
    const asked = await Effect.runPromise(mcp.run(request('files__save', {})))
    await mcp.close()
    const again = await connectMcp([{ name: 'files', transport: folderServer('2025').transport }], {
      questions: true,
    })
    try {
      const done = await Effect.runPromise(again.run(answering(asked, { e1: TAXES })))
      expect(done).toMatchObject({ type: 'done', isError: true })
    } finally {
      await again.close()
    }
  })

  test('a 2026 server asks by answering the call, and the answer reaches it on a new call over any connection', async () => {
    const first = folderServer('2026')
    const mcp = await connectMcp([{ name: 'files', transport: first.transport }], {
      questions: true,
    })
    const asked = await Effect.runPromise(mcp.run(request('files__save', {})))
    await mcp.close()
    expect(asked).toEqual({
      type: 'question',
      question: {
        type: 'mcp_elicitation',
        server: 'files',
        tool: 'save',
        requests: { folder: WHICH_FOLDER },
      },
      state: { via: 'retry', requestState: 'round-1' },
    })
    // The answer goes through another connection, as after a Worker that kept nothing.
    const second = folderServer('2026')
    const again = await connectMcp([{ name: 'files', transport: second.transport }], {
      questions: true,
    })
    try {
      const done = await Effect.runPromise(again.run(answering(asked, { folder: TAXES })))
      expect(done).toEqual({ type: 'done', output: [{ type: 'text', text: 'saved in taxes' }] })
      const retried = second.seen.find((r) => r.method === 'tools/call')?.params
      expect(retried).toMatchObject({
        name: 'save',
        inputResponses: { folder: TAXES },
        requestState: 'round-1',
      })
    } finally {
      await again.close()
    }
  })

  test('a server that asks a client that offers no questions gets a dismissal or fails the call', async () => {
    const legacy = await connectMcp([{ name: 'files', transport: folderServer('2025').transport }])
    const modern = await connectMcp([{ name: 'files', transport: folderServer('2026').transport }])
    try {
      expect(await Effect.runPromise(legacy.run(request('files__save', {})))).toEqual({
        type: 'done',
        output: [{ type: 'text', text: 'saved in nothing' }],
      })
      expect(await Effect.runPromise(modern.run(request('files__save', {})))).toMatchObject({
        type: 'done',
        isError: true,
      })
    } finally {
      await legacy.close()
      await modern.close()
    }
  })

  test('annotations take the defaults of the specification, and a read-only tool never destroys', () => {
    expect(annotations()).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    })
    expect(annotations({ readOnlyHint: true, destructiveHint: true }).destructiveHint).toBe(false)
  })

  test('result content becomes journal parts, binary data as a hashed file', async () => {
    const parts = await toParts({
      content: [
        { type: 'text', text: 'hi' },
        { type: 'image', data: btoa('abc'), mimeType: 'image/png' },
        { type: 'resource_link', uri: 'notes://1', name: 'One' },
      ],
    })
    expect(parts).toEqual([
      { type: 'text', text: 'hi' },
      {
        type: 'file',
        uri: `data:image/png;base64,${btoa('abc')}`,
        mediaType: 'image/png',
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      },
      { type: 'text', text: 'Resource: One (notes://1)' },
    ])
    expect(await toParts({ structuredContent: { a: 1 } })).toEqual([
      { type: 'text', text: '{"a":1}' },
    ])
  })
})

runSuite(
  toolsConformance('connectMcp', async () => {
    const server = fakeServer([], 'secret')
    const tools = await connectMcp([
      {
        name: 'notes',
        url: 'https://notes.example/mcp',
        fetch: (input, init) => {
          const headers = new Headers(init?.headers)
          headers.set('authorization', 'Bearer secret')
          return server(input, { ...init, headers })
        },
      },
    ])
    return { tools, call: { tool: 'notes__search', input: { query: 'x' } } }
  }),
  { describe, test },
)

// MCP connections against a small server that answers JSON-RPC over the Streamable HTTP transport,
// reached only through the `fetch` the test gives, the way an application adds its credentials.

import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { listedTools, type ToolRequest } from '@workers-intelligence-commons/harness'
import { InMemoryTransport } from '@modelcontextprotocol/client'
import {
  annotations,
  connectMcp,
  type McpQuestion,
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

  test('a server’s question goes to the application, and the call waits for the answer', async () => {
    const [client, server] = InMemoryTransport.createLinkedPair()
    const seen: Rpc[] = []
    // A server whose one tool asks the person which folder to use before it answers.
    let answered: ((result: { content?: { folder?: string } }) => void) | undefined
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    server.onmessage = (message) => {
      const rpc = message as Rpc & { result?: { content?: { folder?: string } } }
      if (rpc.method === undefined) return answered?.(rpc.result ?? {})
      seen.push(rpc)
      if (rpc.id === undefined) return
      const reply = (result: Record<string, unknown>) =>
        server.send({ jsonrpc: '2.0', id: rpc.id ?? 0, result })
      switch (rpc.method) {
        case 'initialize':
          return reply({
            protocolVersion: rpc.params?.['protocolVersion'],
            capabilities: { tools: {} },
            serverInfo: { name: 'files', version: '1.0.0' },
          })
        case 'tools/list':
          return reply({ tools: [{ name: 'save', inputSchema: { type: 'object' } }] })
        case 'tools/call':
          answered = (result) =>
            void reply({ content: [{ type: 'text', text: `saved in ${result.content?.folder}` }] })
          return server.send({
            jsonrpc: '2.0',
            id: 'e1',
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: 'Which folder?',
              requestedSchema: { type: 'object', properties: { folder: { type: 'string' } } },
            },
          })
        default:
          return server.send({
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: 'unknown' },
          })
      }
    }
    await server.start()
    const asked: McpQuestion[] = []
    const mcp = await connectMcp([{ name: 'files', transport: () => client }], {
      elicit: async (question) => {
        asked.push(question)
        return { action: 'accept', content: { folder: 'taxes' } }
      },
    })
    try {
      expect(await Effect.runPromise(mcp.run(request('files__save', {})))).toEqual({
        type: 'done',
        output: [{ type: 'text', text: 'saved in taxes' }],
      })
      expect(asked).toEqual([
        {
          server: 'files',
          calls: [{ conversationId: 'c1', callId: 'k1', tool: 'save' }],
          message: 'Which folder?',
          mode: 'form',
          schema: { type: 'object', properties: { folder: { type: 'string' } } },
        },
      ])
      // The client told the server it can ask the person.
      const hello = seen.find((r) => r.method === 'initialize')
      expect(hello?.params?.['capabilities']).toMatchObject({ elicitation: { form: {} } })
    } finally {
      await mcp.close()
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

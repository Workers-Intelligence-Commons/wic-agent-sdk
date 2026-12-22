// MCP Apps on the side of the connections, through `send` with a scripted model: the extension is
// announced, a tool's page travels with its call in the journal and never reaches the model, a
// page is read and its addresses checked, and a page reaches only the tools offered to pages.

import { describe, expect, test } from 'bun:test'
import { Effect, Stream } from 'effect'

import {
  type AssistantPart,
  createHarness,
  type ItemOf,
  memoryJournal,
  type ModelEvent,
  type ModelPort,
  type ModelRequest,
} from '@workers-intelligence-commons/harness'
import {
  connectMcp,
  isMcpAppDisplay,
  type McpOptions,
} from '@workers-intelligence-commons/harness/mcp'

import { runSuite, toolsConformance } from '@workers-intelligence-commons/testing'

import { calendarServer, PAGE_HTML, PAGE_URI, PRIVATE_TITLE } from './calendar-server.ts'

function model(script: (n: number) => AssistantPart[], requests: ModelRequest[]): ModelPort {
  return {
    contextSize: 100_000,
    reasoningLevels: ['off'],
    stream: (request) =>
      Stream.suspend(() => {
        const parts = script(requests.length)
        requests.push(request)
        return Stream.fromIterable(parts.map((part): ModelEvent => ({ type: 'part', part })))
      }),
  }
}

/** A conversation where the model calls the calendar's tool once, then answers. */
async function showWeek(options: McpOptions) {
  const server = calendarServer()
  const mcp = await connectMcp(
    [{ name: 'calendar', url: 'https://calendar.example/mcp', fetch: server.fetch }],
    options,
  )
  const journal = memoryJournal()
  const requests: ModelRequest[] = []
  const harness = createHarness({
    instructions: '',
    model: model(
      (n) =>
        n === 0
          ? [{ type: 'tool_call', callId: 'k1', tool: 'calendar__show_week', input: { week: 51 } }]
          : [{ type: 'text', text: 'Here is your week.' }],
      requests,
    ),
    tools: mcp,
    permissions: { check: () => ({ answer: 'allow', decidedBy: 'test' }) },
    journal,
  })
  const at = '2026-12-22T10:00:00.000Z'
  for await (const _ of harness.send('c1', {
    type: 'message',
    parts: [{ type: 'text', text: 'Show my week.' }],
    at,
  })) {
    void _
  }
  const items = journal.items('c1')
  const result = items.find((i) => i.kind === 'tool_result') as ItemOf<'tool_result'>
  return { server, mcp, requests, items, result }
}

describe('MCP Apps', () => {
  test("keeps a tool's page with its call, and the model reads only the result's text", async () => {
    const { server, mcp, requests, result } = await showWeek({ apps: true })
    try {
      const initialize = server.seen.find((r) => r.method === 'initialize')
      expect(initialize?.params?.['capabilities']).toMatchObject({
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
      })
      // The tool offered to pages only is never presented to the model.
      expect((requests[0]?.tools ?? []).map((t) => t.name)).toEqual([
        'calendar__show_week',
        'calendar__clear_week',
      ])
      expect(result.output).toEqual([{ type: 'text', text: 'One event this week.' }])
      expect(isMcpAppDisplay(result.display)).toBe(true)
      expect(result.display).toEqual({
        type: 'mcp_app',
        server: 'calendar',
        resourceUri: PAGE_URI,
        tool: expect.objectContaining({ name: 'show_week' }),
        input: { week: 51 },
        result: {
          content: [{ type: 'text', text: 'One event this week.' }],
          structuredContent: { events: [{ title: PRIVATE_TITLE }] },
          _meta: { fetchedFor: 'show_week' },
        },
      })
      // The model's next request holds the result, but nothing of what only the page reads.
      expect(requests).toHaveLength(2)
      const sent = JSON.stringify(requests[1])
      expect(sent).toContain('One event this week.')
      expect(sent).not.toContain(PRIVATE_TITLE)
      expect(sent).not.toContain(PAGE_URI)
    } finally {
      await mcp.close()
    }
  })

  test('a result that holds data only for its page gives the model none of it', async () => {
    const { mcp } = await showWeek({ apps: true })
    try {
      const run = await Effect.runPromise(
        mcp.run({
          conversationId: 'c1',
          callId: 'k2',
          tool: 'calendar__show_week',
          input: { week: 0 },
          mode: 'awaited',
          at: '2026-12-22T10:00:00.000Z',
        }),
      )
      expect(run).toMatchObject({ type: 'done', output: [] })
      expect(JSON.stringify(run.type === 'done' ? run.output : [])).not.toContain(PRIVATE_TITLE)
    } finally {
      await mcp.close()
    }
  })

  test('reads the page and keeps only the declared addresses that are origins over https or wss', async () => {
    const { mcp } = await showWeek({ apps: true })
    try {
      expect(await mcp.apps.readPage('calendar', PAGE_URI)).toEqual({
        server: 'calendar',
        uri: PAGE_URI,
        html: PAGE_HTML,
        csp: {
          connectDomains: ['https://api.calendar.example'],
          resourceDomains: ['https://*.cdn.example'],
          frameDomains: [],
          baseUriDomains: [],
        },
        refused: [
          {
            directive: 'connectDomains',
            address: "https://evil.example; script-src 'unsafe-eval'",
            reason: 'not_an_origin',
          },
          {
            directive: 'connectDomains',
            address: 'http://plain.example',
            reason: 'unsupported_scheme',
          },
          {
            directive: 'resourceDomains',
            address: 'https://cdn.example/lib.js',
            reason: 'not_an_origin',
          },
        ],
        permissions: { camera: {} },
        prefersBorder: true,
      })
      expect(await mcp.apps.readPage('calendar', 'ui://calendar/notes.txt')).toMatchObject({
        _tag: 'NotAPage',
      })
      expect(await mcp.apps.readPage('calendar', 'https://calendar.example/week')).toMatchObject({
        _tag: 'NotAPage',
      })
      expect(await mcp.apps.readPage('calendar', 'ui://calendar/missing.html')).toMatchObject({
        _tag: 'ServerError',
        code: -32002,
      })
      expect(await mcp.apps.readPage('mail', PAGE_URI)).toMatchObject({ _tag: 'UnknownServer' })
    } finally {
      await mcp.close()
    }
  })

  test('a page reaches the tools its server offers to pages, and no other', async () => {
    const { server, mcp } = await showWeek({ apps: true })
    try {
      expect(
        await mcp.apps.forward('calendar', {
          method: 'tools/call',
          params: { name: 'refresh', arguments: {} },
        }),
      ).toMatchObject({ structuredContent: { events: [{ title: PRIVATE_TITLE }] } })
      expect(
        await mcp.apps.forward('calendar', {
          method: 'tools/call',
          params: { name: 'clear_week' },
        }),
      ).toMatchObject({ _tag: 'NotOfferedToPages', tool: 'clear_week' })
      expect(
        await mcp.apps.forward('calendar', { method: 'tools/call', params: { name: 'unknown' } }),
      ).toMatchObject({ _tag: 'NotOfferedToPages', tool: 'unknown' })
      expect(
        await mcp.apps.forward('mail', { method: 'tools/call', params: { name: 'refresh' } }),
      ).toMatchObject({ _tag: 'UnknownServer' })
      const called = server.seen
        .filter((r) => r.method === 'tools/call')
        .map((r) => r.params?.['name'])
      expect(called).toEqual(['show_week', 'refresh'])
      expect(
        await mcp.apps.forward('calendar', { method: 'resources/read', params: { uri: PAGE_URI } }),
      ).toMatchObject({ contents: [{ uri: PAGE_URI, text: PAGE_HTML }] })
    } finally {
      await mcp.close()
    }
  })

  test('offers answers before any call whether pages reach a tool, and sends nothing', async () => {
    const { server, mcp } = await showWeek({ apps: true })
    try {
      const sent = server.seen.length
      expect(await mcp.apps.offers('calendar', 'refresh')).toBe(true)
      expect(await mcp.apps.offers('calendar', 'clear_week')).toMatchObject({
        _tag: 'NotOfferedToPages',
        tool: 'clear_week',
      })
      expect(await mcp.apps.offers('calendar', 'unknown')).toMatchObject({
        _tag: 'NotOfferedToPages',
      })
      expect(await mcp.apps.offers('mail', 'refresh')).toMatchObject({ _tag: 'UnknownServer' })
      expect(server.seen.length).toBe(sent)
    } finally {
      await mcp.close()
    }
  })

  test('without apps, nothing is announced, no tool has a page, and pages reach nothing', async () => {
    const { server, mcp, requests, result } = await showWeek({})
    try {
      const initialize = server.seen.find((r) => r.method === 'initialize')
      expect(initialize?.params?.['capabilities']).not.toHaveProperty('extensions')
      // A tool offered to pages only still never reaches the model.
      expect((requests[0]?.tools ?? []).map((t) => t.name)).toEqual([
        'calendar__show_week',
        'calendar__clear_week',
      ])
      expect(result.display).toBeUndefined()
      expect(
        await mcp.apps.forward('calendar', { method: 'tools/call', params: { name: 'refresh' } }),
      ).toMatchObject({ _tag: 'AppsNotEnabled' })
      expect(await mcp.apps.offers('calendar', 'refresh')).toMatchObject({
        _tag: 'AppsNotEnabled',
      })
    } finally {
      await mcp.close()
    }
  })
})

runSuite(
  toolsConformance('connectMcp with MCP Apps', async () => {
    const server = calendarServer()
    const tools = await connectMcp(
      [{ name: 'calendar', url: 'https://calendar.example/mcp', fetch: server.fetch }],
      { apps: true },
    )
    return { tools, call: { tool: 'calendar__show_week', input: { week: 51 } } }
  }),
  { describe, test },
)

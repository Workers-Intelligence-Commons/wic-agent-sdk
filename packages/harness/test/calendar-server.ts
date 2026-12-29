// A small MCP server that offers a calendar page with MCP Apps, answering JSON-RPC over the
// Streamable HTTP transport through the `fetch` the test gives. It records every request, so a
// test can check what reached it.

export type Rpc = {
  jsonrpc: '2.0'
  id?: number | string
  method: string
  params?: Record<string, unknown>
}

export const PAGE_URI = 'ui://calendar/week.html'
export const PAGE_HTML = '<!DOCTYPE html><html><body>Week</body></html>'

/** Only the page reads this: it is in the result's structured content, never in its text. */
export const PRIVATE_TITLE = 'Dentist at 9'

const TOOLS = [
  {
    name: 'show_week',
    description: 'Shows the events of a week.',
    inputSchema: { type: 'object', properties: { week: { type: 'number' } } },
    _meta: { ui: { resourceUri: PAGE_URI } },
  },
  {
    name: 'refresh',
    description: 'Reads the events again, for the page.',
    inputSchema: { type: 'object' },
    _meta: { ui: { resourceUri: PAGE_URI, visibility: ['app'] } },
  },
  {
    name: 'clear_week',
    description: 'Deletes every event of a week.',
    inputSchema: { type: 'object' },
    _meta: { ui: { visibility: ['model'] } },
  },
]

export function calendarServer() {
  const seen: Rpc[] = []
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if ((init?.method ?? 'GET') !== 'POST') return new Response(null, { status: 405 })
    const rpc = JSON.parse(String(init?.body)) as Rpc
    seen.push(rpc)
    if (rpc.id === undefined) return new Response(null, { status: 202 })
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: '2.0', id: rpc.id, result }, { headers: { 'mcp-session-id': 's1' } })
    const error = (code: number, message: string) =>
      Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code, message } })
    switch (rpc.method) {
      case 'initialize':
        return reply({
          protocolVersion: rpc.params?.['protocolVersion'],
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'calendar', version: '1.0.0' },
        })
      case 'tools/list':
        return reply({ tools: TOOLS })
      case 'tools/call': {
        const name = rpc.params?.['name']
        const week = (rpc.params?.['arguments'] as { week?: number } | undefined)?.week
        if (name === 'show_week' && week === 0) {
          return reply({ content: [], structuredContent: { events: [{ title: PRIVATE_TITLE }] } })
        }
        if (name === 'show_week' || name === 'refresh') {
          return reply({
            content: [{ type: 'text', text: 'One event this week.' }],
            structuredContent: { events: [{ title: PRIVATE_TITLE }] },
            _meta: { fetchedFor: name },
          })
        }
        if (name === 'clear_week') return reply({ content: [{ type: 'text', text: 'Cleared.' }] })
        return error(-32602, `no tool ${String(name)}`)
      }
      case 'resources/read': {
        const uri = rpc.params?.['uri']
        if (uri === PAGE_URI) {
          return reply({
            contents: [
              {
                uri,
                mimeType: 'text/html;profile=mcp-app',
                text: PAGE_HTML,
                _meta: {
                  ui: {
                    csp: {
                      connectDomains: [
                        'https://api.calendar.example',
                        "https://evil.example; script-src 'unsafe-eval'",
                        'http://plain.example',
                      ],
                      resourceDomains: ['https://*.cdn.example/', 'https://cdn.example/lib.js'],
                    },
                    permissions: { camera: {}, teleport: {} },
                    prefersBorder: true,
                  },
                },
              },
            ],
          })
        }
        if (uri === 'ui://calendar/notes.txt') {
          return reply({ contents: [{ uri, mimeType: 'text/plain', text: 'notes' }] })
        }
        return error(-32002, `no resource ${String(uri)}`)
      }
      default:
        return error(-32601, 'unknown')
    }
  }
  return { fetch, seen }
}

// The bridge to a page of MCP Apps, with a fake page on the other side of the channel: the page is
// the guest `App` of the MCP Apps package, as a real page would run it. Its requests for its server
// go through the application's handler, then to the real connections of `./mcp`, so the whole way
// from a page to a server is exercised.

import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { InMemoryTransport } from '@modelcontextprotocol/client'
import { App } from '@modelcontextprotocol/ext-apps'
import {
  connectMcp,
  isMcpAppDisplay,
  type McpAppDisplay,
} from '@workers-intelligence-commons/harness/mcp'
import {
  openPage,
  type PageOptions,
  type PageRequest,
} from '@workers-intelligence-commons/harness/mcp/page'

import { calendarServer, PRIVATE_TITLE } from './calendar-server.ts'

const host = { name: 'host', version: '1.0.0' }

/**
 * A page on the other end of a fresh channel, declaring the inline and fullscreen modes. It
 * records the notifications it receives; `connect` runs its handshake.
 */
async function fakePage(options: Omit<PageOptions, 'channel'>) {
  const [hostSide, pageSide] = InMemoryTransport.createLinkedPair()
  const opened = await openPage({ ...options, channel: hostSide })
  const app = new App(
    { name: 'calendar-page', version: '1.0.0' },
    { availableDisplayModes: ['inline', 'fullscreen'] },
    { autoResize: false },
  )
  const received: { method: string; params: unknown }[] = []
  app.ontoolinput = (params) => received.push({ method: 'tool-input', params })
  app.ontoolresult = (params) => received.push({ method: 'tool-result', params })
  app.ontoolcancelled = (params) => received.push({ method: 'tool-cancelled', params })
  app.onhostcontextchanged = (params) => received.push({ method: 'context', params })
  app.onteardown = (params) => {
    received.push({ method: 'teardown', params })
    return {}
  }
  return { opened, app, received, connect: () => app.connect(pageSide) }
}

/** Waits until `check` holds, for messages that cross the channel on later ticks. */
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 1))
  expect(check()).toBe(true)
}

/** The display of a real call to the calendar's tool, and the connections it came through. */
async function shownWeek() {
  const server = calendarServer()
  const mcp = await connectMcp(
    [{ name: 'calendar', url: 'https://calendar.example/mcp', fetch: server.fetch }],
    { apps: true },
  )
  const run = await Effect.runPromise(
    mcp.run({
      conversationId: 'c1',
      callId: 'k1',
      tool: 'calendar__show_week',
      input: { week: 51 },
      mode: 'awaited',
      at: '2026-12-22T10:00:00.000Z',
    }),
  )
  if (run.type !== 'done' || !isMcpAppDisplay(run.display)) {
    throw new Error(`expected a page, got ${JSON.stringify(run)}`)
  }
  return { server, mcp, display: run.display }
}

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { code?: number; message?: string }) => ({ code: error.code, message: error.message }),
  )

describe('MCP Apps page', () => {
  test('shows the call a page came with, and its requests reach its server only through the application', async () => {
    const { server, mcp, display } = await shownWeek()
    const asked: PageRequest[] = []
    try {
      const page = await fakePage({
        host,
        call: display,
        context: { theme: 'dark', displayMode: 'inline' },
        handlers: {
          // The application's decision: the page may refresh, and nothing else.
          server: async (request) => {
            asked.push(request)
            if (request.method === 'tools/call' && request.params.name !== 'refresh') {
              return { refused: 'The person did not allow this.' }
            }
            return mcp.apps.forward(display.server, request)
          },
        },
      })
      // A new result given before the page is ready waits for its handshake.
      page.opened.showResult({ content: [{ type: 'text', text: 'Two events.' }] })
      await page.connect()
      await page.opened.ready

      const context = page.app.getHostContext()
      expect(context?.theme).toBe('dark')
      expect(context?.toolInfo?.tool.name).toBe('show_week')
      const abilities = page.app.getHostCapabilities()
      expect(abilities).toMatchObject({ serverTools: {}, serverResources: {}, sandbox: {} })
      expect(abilities).not.toHaveProperty('openLinks')
      expect(abilities).not.toHaveProperty('downloadFile')

      await until(() => page.received.length >= 3)
      expect(page.received).toEqual([
        { method: 'tool-input', params: { arguments: { week: 51 } } },
        { method: 'tool-result', params: display.result },
        { method: 'tool-result', params: { content: [{ type: 'text', text: 'Two events.' }] } },
      ])

      const refreshed = await page.app.callServerTool({ name: 'refresh', arguments: {} })
      expect(refreshed.structuredContent).toEqual({ events: [{ title: PRIVATE_TITLE }] })
      expect(await errorOf(page.app.callServerTool({ name: 'clear_week', arguments: {} }))).toEqual(
        { code: -32000, message: expect.stringContaining('The person did not allow this.') },
      )
      // The application can let a call through that the server does not offer to pages: the
      // connections still refuse it.
      expect(asked.map((r) => r.method)).toEqual(['tools/call', 'tools/call'])
      expect(
        server.seen.filter((r) => r.method === 'tools/call').map((r) => r.params?.['name']),
      ).toEqual(['show_week', 'refresh'])

      // A request without a handler is refused, and nothing reaches the application.
      expect(await errorOf(page.app.openLink({ url: 'https://example.com' }))).toMatchObject({
        code: -32601,
      })
      await page.opened.close()
    } finally {
      await mcp.close()
    }
  })

  test("refuses a server's refusal of a page's tool call with the server's own failure", async () => {
    const { mcp, display } = await shownWeek()
    try {
      const page = await fakePage({
        host,
        call: display,
        handlers: {
          // An application that lets every call through still cannot reach a tool for the model only.
          server: (request) => mcp.apps.forward(display.server, request),
        },
      })
      await page.connect()
      expect(await errorOf(page.app.callServerTool({ name: 'clear_week', arguments: {} }))).toEqual(
        {
          code: -32000,
          message: expect.stringContaining('does not offer clear_week to its pages'),
        },
      )
      await page.opened.close()
    } finally {
      await mcp.close()
    }
  })

  test('answers what a page asks of the application through its handlers', async () => {
    const opened: string[] = []
    const messages: unknown[] = []
    const modes: string[] = []
    const saved: unknown[] = []
    const sizes: unknown[] = []
    let teardownAsked = 0
    const call: Pick<McpAppDisplay, 'tool' | 'input'> = {
      tool: { name: 'show_week', inputSchema: { type: 'object' } },
      input: {},
    }
    const page = await fakePage({
      host,
      call,
      context: { displayMode: 'inline' },
      viewState: { maxBytes: 64, saved: { page: 2 } },
      handlers: {
        openLink: async (url) => {
          if (url.startsWith('https://')) opened.push(url)
          else return { refused: 'The person declined.' }
        },
        message: async (message) => {
          messages.push(message)
        },
        requestDisplayMode: async (mode) => {
          modes.push(mode)
          return mode
        },
        saveViewState: async (state) => {
          saved.push(state)
        },
        sizeChanged: (size) => sizes.push(size),
        requestTeardown: () => teardownAsked++,
      },
    })
    await page.connect()
    expect(page.app.getHostContext()?.viewState).toEqual({ page: 2 })
    expect(page.opened.app().info).toEqual({ name: 'calendar-page', version: '1.0.0' })

    await page.app.openLink({ url: 'https://calendar.example/week/51' })
    expect(opened).toEqual(['https://calendar.example/week/51'])
    expect(await errorOf(page.app.openLink({ url: 'javascript:alert(1)' }))).toEqual({
      code: -32000,
      message: expect.stringContaining('The person declined.'),
    })

    await page.app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Book it.' }] })
    expect(messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Book it.' }] }])

    // A mode the page did not declare is never asked of the application.
    expect(await page.app.requestDisplayMode({ mode: 'pip' })).toMatchObject({ mode: 'inline' })
    expect(await page.app.requestDisplayMode({ mode: 'fullscreen' })).toMatchObject({
      mode: 'fullscreen',
    })
    expect(modes).toEqual(['fullscreen'])
    await until(() => page.received.some((r) => r.method === 'context'))
    expect(page.received.find((r) => r.method === 'context')?.params).toMatchObject({
      displayMode: 'fullscreen',
    })

    await page.app.setViewState({ page: 3 })
    expect(saved).toEqual([{ page: 3 }])
    expect(await errorOf(page.app.setViewState({ text: 'x'.repeat(100) }))).toMatchObject({
      code: -32602,
    })
    expect(saved).toEqual([{ page: 3 }])

    await page.app.sendSizeChanged({ width: 300, height: 200 })
    await page.app.requestTeardown()
    await until(() => sizes.length === 1 && teardownAsked === 1)
    expect(sizes).toEqual([{ width: 300, height: 200 }])

    page.opened.cancel('The call was interrupted.')
    await page.opened.teardown()
    await until(() => page.received.some((r) => r.method === 'tool-cancelled'))
    expect(page.received.filter((r) => r.method !== 'context')).toEqual([
      { method: 'tool-input', params: { arguments: {} } },
      { method: 'tool-cancelled', params: { reason: 'The call was interrupted.' } },
      { method: 'teardown', params: {} },
    ])
    await page.opened.close()
  })
})

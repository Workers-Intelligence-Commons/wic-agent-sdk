// The messages exchanged with a page of MCP Apps, on the side of the application that shows it.
// The application draws the page, isolates it, and gives the channel to the page; this module
// reads and writes the messages on that channel. It holds no MCP connection: a request of the
// page for its server goes to the application's `server` handler, which decides whether it may
// run and brings it to `apps.forward` where the connections live.

import {
  type CallToolResult,
  type ContentBlock,
  type CreateMessageRequest,
  type CreateMessageResult,
  type CreateMessageResultWithTools,
  type EmbeddedResource,
  type Implementation,
  type ListToolsResult,
  type LoggingMessageNotification,
  ProtocolError,
  type ResourceLink,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client'
import {
  AppBridge,
  type McpUiAppCapabilities,
  type McpUiDisplayMode,
  type McpUiHostCapabilities,
  type McpUiHostContext,
  type McpUiSupportedContentBlockModalities,
} from '@modelcontextprotocol/ext-apps/app-bridge'

import {
  isMcpAppFailure,
  type McpAppDisplay,
  type McpAppFailure,
  type PageRequest,
  type PageResult,
} from './apps.ts'

export { PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge'
export type {
  McpUiDisplayMode,
  McpUiHostCapabilities,
  McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/app-bridge'
export * from './apps.ts'

/** A request the application refuses, with the reason the page receives. */
export type Refusal = { refused: string }

const isRefusal = (value: unknown): value is Refusal =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { refused?: unknown }).refused === 'string'

/**
 * What the application does for a page. Each handler is optional: the page is told only of the
 * abilities whose handler is given, and a request without a handler is refused as unknown.
 */
export type PageHandlers = {
  /**
   * A request of the page for the server it came from. The application decides whether it may
   * run, then sends it to `apps.forward` with the server of the page's `McpAppDisplay`, never a
   * server the page names.
   */
  server?: (
    request: PageRequest,
    signal: AbortSignal,
  ) => Promise<PageResult | McpAppFailure | Refusal>
  /** A message the page sends to the conversation, as the person's (`ui/message`). */
  message?: (message: { role: 'user'; content: ContentBlock[] }) => Promise<void | Refusal>
  /** An address the page asks to open (`ui/open-link`). */
  openLink?: (url: string) => Promise<void | Refusal>
  /** Files the page asks to save (`ui/download-file`). */
  downloadFile?: (contents: (EmbeddedResource | ResourceLink)[]) => Promise<void | Refusal>
  /**
   * What the page wants the model to know in later turns; each update replaces the one before
   * (`ui/update-model-context`).
   */
  updateModelContext?: (context: {
    content?: ContentBlock[]
    structuredContent?: Record<string, unknown>
  }) => Promise<void | Refusal>
  /**
   * A display mode the page asks for, among those it declared; resolves to the mode the page is
   * then in (`ui/request-display-mode`). Without it, the page stays in its mode.
   */
  requestDisplayMode?: (mode: McpUiDisplayMode) => Promise<McpUiDisplayMode>
  /**
   * Saves what the page asks to keep, which replaces what it kept before; `null` clears it
   * (`ui/set-view-state`). Given with `viewState`.
   */
  saveViewState?: (state: Record<string, unknown> | null) => Promise<void | Refusal>
  /** A model call the page asks for (`sampling/createMessage`). */
  sample?: (
    params: CreateMessageRequest['params'],
    signal: AbortSignal,
  ) => Promise<CreateMessageResult | CreateMessageResultWithTools | Refusal>
  /** A log entry of the page (`notifications/message`). */
  log?: (entry: LoggingMessageNotification['params']) => void
  /** The size of the page's content changed (`ui/notifications/size-changed`). */
  sizeChanged?: (size: { width?: number; height?: number }) => void
  /** The page asks to be closed (`ui/notifications/request-teardown`). */
  requestTeardown?: () => void
}

export type PageOptions = {
  /**
   * The channel to the page, for example `new PostMessageTransport(frame.contentWindow,
   * frame.contentWindow)`. Give the frame its page only after `openPage` resolves, so that the
   * page's first message finds the bridge listening.
   */
  channel: Transport
  /** The application, as the page learns it. */
  host: Implementation
  /** What the page learns of where it is shown: theme, styles, locale, sizes, display mode. */
  context?: Omit<McpUiHostContext, 'toolInfo' | 'viewState'>
  /**
   * The call the page shows, such as the `display` of a `tool_result`. Its input reaches the page
   * once the page is ready, then its result when there is one. Absent for a page that no tool call
   * brought.
   */
  call?: Pick<McpAppDisplay, 'tool' | 'input'> & { result?: CallToolResult }
  /** What the page may keep between two showings, and what it kept. */
  viewState?: { maxBytes: number; saved: Record<string, unknown> | null }
  /** The content a page may send in a message and in a model context update; text alone by default. */
  accepts?: {
    message?: McpUiSupportedContentBlockModalities
    modelContext?: McpUiSupportedContentBlockModalities
  }
  /** What the frame grants the page, which the page learns; nothing by default. */
  sandbox?: McpUiHostCapabilities['sandbox']
  handlers: PageHandlers
}

/** A page connected over its channel. */
export type Page = {
  /** Resolves once the page has finished its handshake. */
  readonly ready: Promise<void>
  /** The page's name and abilities, once it is ready. */
  readonly app: () => { info?: Implementation; capabilities?: McpUiAppCapabilities }
  /** Gives the page a new result of its call, such as new data from the agent. */
  readonly showResult: (result: CallToolResult) => void
  /** Tells the page that its call will bring no result. */
  readonly cancel: (reason?: string) => void
  /** Tells the page what changed of where it is shown. */
  readonly changeContext: (context: Omit<McpUiHostContext, 'toolInfo' | 'viewState'>) => void
  /**
   * Asks the page to end before the application removes it, and resolves once the page answered,
   * whether it accepted or failed. The request carries no reason: the 2026-01-26 text of MCP Apps
   * gives it one, but the schema of the package drops it.
   */
  readonly teardown: () => Promise<void>
  /** The tools the page itself offers, when it declared any. */
  readonly tools: {
    list: (cursor?: string) => Promise<ListToolsResult>
    call: (name: string, input?: Record<string, unknown>) => Promise<CallToolResult>
  }
  /** Stops reading and writing on the channel. */
  readonly close: () => Promise<void>
}

/** The JSON-RPC code of a request the application refused or could not serve. */
export const REFUSED = -32000

function refuse(reason: string): never {
  throw new ProtocolError(REFUSED, reason)
}

/** The answer to a request, or the refusal it becomes. */
function answer<T>(value: T | Refusal | McpAppFailure): T {
  if (isRefusal(value)) refuse(value.refused)
  if (isMcpAppFailure(value)) {
    throw new ProtocolError(value._tag === 'ServerError' ? value.code : REFUSED, value.message)
  }
  return value
}

/** The cursor of a listing a page asks for, when it gives one. */
const cursorOf = (params: { cursor?: string | undefined } | undefined) =>
  params?.cursor !== undefined ? { params: { cursor: params.cursor } } : {}

/**
 * Connects a page over the channel the application gives, and answers its requests through the
 * application's handlers. Resolves once the bridge listens on the channel.
 */
export async function openPage(options: PageOptions): Promise<Page> {
  const { handlers } = options
  const text = { text: {} }
  const capabilities: McpUiHostCapabilities = {
    ...(handlers.openLink ? { openLinks: {} } : {}),
    ...(handlers.downloadFile ? { downloadFile: {} } : {}),
    ...(handlers.server ? { serverTools: {}, serverResources: {} } : {}),
    ...(handlers.log ? { logging: {} } : {}),
    ...(handlers.message ? { message: options.accepts?.message ?? text } : {}),
    ...(handlers.updateModelContext
      ? { updateModelContext: options.accepts?.modelContext ?? text }
      : {}),
    ...(handlers.sample ? { sampling: {} } : {}),
    ...(options.viewState
      ? {
          viewState: {
            maxBytes: options.viewState.maxBytes,
            ...(handlers.saveViewState ? {} : { readOnly: true }),
          },
        }
      : {}),
    sandbox: options.sandbox ?? {},
  }
  let context: McpUiHostContext = {
    ...options.context,
    ...(options.call ? { toolInfo: { tool: options.call.tool as Tool } } : {}),
    ...(options.viewState ? { viewState: options.viewState.saved } : {}),
  }
  const bridge = new AppBridge(null, options.host, capabilities, { hostContext: context })

  // Nothing reaches the page before it says it is initialized.
  let ready = false
  const waiting: (() => Promise<void>)[] = []
  const whenReady = (send: () => Promise<void>) => {
    if (ready) void send().catch(() => undefined)
    else waiting.push(send)
  }
  let markReady: (() => void) | undefined
  const readyPromise = new Promise<void>((resolve) => {
    markReady = resolve
  })
  bridge.oninitialized = () => {
    if (ready) return
    ready = true
    for (const send of waiting.splice(0)) void send().catch(() => undefined)
    markReady?.()
  }
  if (options.call) {
    const { input, result } = options.call
    whenReady(() => bridge.sendToolInput({ arguments: input }))
    if (result) whenReady(() => bridge.sendToolResult(result))
  }

  const { server } = handlers
  if (server) {
    const forward = async <R extends PageRequest>(request: R, signal: AbortSignal) =>
      answer(await server(request, signal)) as PageResult<R['method']>
    bridge.oncalltool = (params, extra) =>
      forward(
        {
          method: 'tools/call',
          params: {
            name: params.name,
            ...(params.arguments ? { arguments: params.arguments } : {}),
          },
        },
        extra.mcpReq.signal,
      )
    bridge.onreadresource = (params, extra) =>
      forward({ method: 'resources/read', params: { uri: params.uri } }, extra.mcpReq.signal)
    bridge.onlistresources = (params, extra) =>
      forward({ method: 'resources/list', ...cursorOf(params) }, extra.mcpReq.signal)
    bridge.onlistresourcetemplates = (params, extra) =>
      forward({ method: 'resources/templates/list', ...cursorOf(params) }, extra.mcpReq.signal)
    bridge.onlistprompts = (params, extra) =>
      forward({ method: 'prompts/list', ...cursorOf(params) }, extra.mcpReq.signal)
  }
  const { message, openLink, downloadFile, updateModelContext, saveViewState, sample } = handlers
  if (message) {
    // `onmessage` is the bridge's handler of `ui/message` requests, not an event.
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    bridge.onmessage = async (params) => {
      answer(await message({ role: params.role, content: params.content }))
      return {}
    }
  }
  if (openLink) {
    bridge.onopenlink = async (params) => {
      answer(await openLink(params.url))
      return {}
    }
  }
  if (downloadFile) {
    bridge.ondownloadfile = async (params) => {
      answer(await downloadFile(params.contents))
      return {}
    }
  }
  if (updateModelContext) {
    bridge.onupdatemodelcontext = async (params) => {
      answer(
        await updateModelContext({
          ...(params.content ? { content: params.content } : {}),
          ...(params.structuredContent ? { structuredContent: params.structuredContent } : {}),
        }),
      )
      return {}
    }
  }
  if (saveViewState) {
    bridge.onsetviewstate = async (params) => {
      answer(await saveViewState(params.state))
      return {}
    }
  }
  if (sample) {
    bridge.oncreatesamplingmessage = async (params, extra) =>
      answer(await sample(params, extra.mcpReq.signal))
  }
  const { requestDisplayMode } = handlers
  if (requestDisplayMode) {
    bridge.onrequestdisplaymode = async ({ mode }) => {
      const current = context.displayMode ?? 'inline'
      // MCP Apps forbids switching a page to a mode it did not declare.
      const declared = bridge.getAppCapabilities()?.availableDisplayModes
      if (declared && !declared.includes(mode)) return { mode: current }
      const next = await requestDisplayMode(mode)
      if (next !== current) setContext({ ...context, displayMode: next })
      return { mode: next }
    }
  }
  if (handlers.log) bridge.onloggingmessage = handlers.log
  if (handlers.sizeChanged) bridge.onsizechange = handlers.sizeChanged
  if (handlers.requestTeardown) {
    const requestTeardown = handlers.requestTeardown
    bridge.onrequestteardown = () => requestTeardown()
  }

  // The bridge sends what changed, once the page is ready; before, the page reads it at its
  // handshake.
  const setContext = (next: McpUiHostContext) => {
    context = next
    bridge.setHostContext(next)
  }

  await bridge.connect(options.channel)
  return {
    ready: readyPromise,
    app: () => {
      const info = bridge.getAppVersion()
      const appCapabilities = bridge.getAppCapabilities()
      return {
        ...(info ? { info } : {}),
        ...(appCapabilities ? { capabilities: appCapabilities } : {}),
      }
    },
    showResult: (result) => whenReady(() => bridge.sendToolResult(result)),
    cancel: (reason) =>
      whenReady(() => bridge.sendToolCancelled(reason !== undefined ? { reason } : {})),
    changeContext: (next) => {
      const kept = {
        ...(context.toolInfo ? { toolInfo: context.toolInfo } : {}),
        ...(context.viewState !== undefined ? { viewState: context.viewState } : {}),
      }
      setContext({ ...next, ...kept })
    },
    teardown: async () => {
      if (!ready) return
      await bridge.teardownResource({}).catch(() => undefined)
    },
    tools: {
      list: (cursor) => bridge.listTools(cursor !== undefined ? { cursor } : {}),
      call: (name, input) => bridge.callTool({ name, arguments: input ?? {} }),
    },
    close: () => bridge.close(),
  }
}

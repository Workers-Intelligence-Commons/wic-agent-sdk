// MCP servers as a tools port. Each connection opens on demand, negotiates the protocol version,
// lists the server's tools, and reopens after a disconnection; a broken connection gives the call an
// error result and never fails the turn. This file uses only web-standard APIs: launching a local
// server over stdio is in `./node`, and the messages exchanged with a page of MCP Apps are in
// `./page`.
//
// The application holds the connections, not the harness, and keeps them as long as it wants.

import {
  Client,
  isInputRequiredResult,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client'
import {
  getToolUiResourceUri,
  type McpUiResourceMeta,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/app-bridge'
import { Effect } from 'effect'

import { ToolFailed } from '../failures.ts'
import type { Meta, Part } from '../journal.ts'
import type { ToolRequest, ToolRun, ToolsPort } from '../ports.ts'
import type { ToolAnnotations, ToolSpec } from '../tools.ts'
import {
  checkCsp,
  MCP_APPS_EXTENSION,
  type McpAppDisplay,
  type McpAppFailure,
  type McpAppPage,
  type McpAppTool,
  type PageRequest,
  type PageResult,
  permissionsOf,
  visibilityOf,
} from './apps.ts'

export * from './apps.ts'

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type McpServer = {
  /** Prefixes the name of each of its tools: `<name>__<tool>`. */
  name: string
  /** Tools offered; absent, all of them. */
  allow?: readonly string[]
  /** Tools refused, applied after `allow`. */
  deny?: readonly string[]
  /** Set as the metadata of each of its tools, for the permissions port to read. */
  meta?: Meta
} & (
  | {
      /** Address of the server, over the Streamable HTTP transport. */
      url: string
      /**
       * Every request to the server goes through it. The application adds the credentials here:
       * a key, an OAuth token it refreshes and replays, a signature.
       */
      fetch: Fetch
    }
  | {
      /** A transport the application builds, for example `stdioServer` from `./node`. */
      transport: () => Transport
    }
)

/**
 * One question of an MCP server to the person (MCP elicitation). In the form mode, `schema` is the
 * JSON schema of the answer; in the URL mode, the person opens `url`.
 */
export type McpElicitation = { message: string } & (
  | { mode: 'form'; schema: Record<string, unknown> }
  | { mode: 'url'; url: string }
)

/**
 * What a call to an MCP tool asks the person: the `question` of its `tool_question` item. The
 * server may ask several things at once, each under its own key.
 */
export type McpQuestion = {
  type: 'mcp_elicitation'
  server: string
  tool: string
  requests: Record<string, McpElicitation>
}

/** Whether the question of a `tool_question` item comes from an MCP server. */
export const isMcpQuestion = (question: unknown): question is McpQuestion =>
  typeof question === 'object' &&
  question !== null &&
  (question as { type?: unknown }).type === 'mcp_elicitation'

/** The person's answer to one request: accepted with the content the form asked for, declined, or dismissed. */
export type McpAnswer =
  | { action: 'accept'; content?: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' }

/**
 * The `answer` of the `tool_answer` input, one answer per key of the question's requests. A key
 * left out counts as dismissed.
 */
export type McpAnswers = Record<string, McpAnswer>

export type McpOptions = {
  /** The identity announced to the servers. */
  clientInfo?: { name: string; version: string }
  /**
   * Tells the servers that this client can ask the person their questions. A question then ends
   * the call's run with a `question`, which the harness writes and waits on, and the call runs
   * again with the answers. Without it, the servers are told that this client asks nothing.
   */
  questions?: boolean
  /**
   * Tells the servers that the application shows the pages of MCP Apps. A call to a tool that has
   * a page then keeps, as the `display` of its result, what the page is shown with, and the model
   * reads only the result's `content`. Without it, no tool has a page.
   */
  apps?: boolean
}

/**
 * The part of MCP Apps that needs the connections. The application reads a page here to show it,
 * and brings here what a page asks of its server, once it has decided that the request may run.
 * Every failure is returned as a value, never thrown.
 */
export type McpApps = {
  /** Reads the page `uri` of `server` and checks the addresses it declares. */
  readPage: (server: string, uri: string) => Promise<McpAppPage | McpAppFailure>
  /**
   * Whether `server` offers `tool` to its pages, by the rule `forward` applies to a tool call:
   * `true`, or the failure `forward` would return. Nothing is sent to the server.
   */
  offers: (server: string, tool: string) => Promise<true | McpAppFailure>
  /**
   * Sends to `server` a request of a page that came from it. A tool call is refused unless the
   * server offers the tool to pages and the application's `allow` and `deny` keep it.
   */
  forward: <R extends PageRequest>(
    server: string,
    request: R,
    signal?: AbortSignal,
  ) => Promise<PageResult<R['method']> | McpAppFailure>
}

/** The tools of every server, and a way to close the connections. */
export type McpTools = ToolsPort & {
  /** The part of MCP Apps that needs the connections; it refuses everything without `apps`. */
  apps: McpApps
  /**
   * Tries again every server whose connection is closed or never opened, and resolves once each
   * attempt has ended, whether it succeeded or not. Listing never connects: a server's tools
   * appear in the list after a reconnection reaches it.
   */
  reconnect: () => Promise<void>
  close: () => Promise<void>
}

/** Values the MCP specification gives an annotation a server leaves out. */
const DEFAULT_ANNOTATIONS: Required<Omit<ToolAnnotations, 'title'>> = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
}

/**
 * Annotations with the defaults filled in. MCP gives `destructiveHint` a meaning only for a tool
 * that writes, so a read-only tool is never destructive.
 */
export function annotations(declared: ToolAnnotations = {}): ToolAnnotations {
  const merged = { ...DEFAULT_ANNOTATIONS, ...declared }
  if (merged.readOnlyHint) merged.destructiveHint = false
  return merged
}

const SEPARATOR = '__'

type McpTool = McpAppTool & { annotations?: ToolAnnotations }

/** The page of a tool, when the tool has one that reads as an address of MCP Apps. */
function pageOf(tool: McpTool): string | undefined {
  try {
    return getToolUiResourceUri({ _meta: tool._meta })
  } catch {
    return undefined
  }
}

type Content =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name?: string }
  | { type: 'resource'; resource: { uri: string; text?: string; blob?: string; mimeType?: string } }

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

async function dataPart(data: string, mediaType: string): Promise<Part> {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
  const sha256 = hex(await crypto.subtle.digest('SHA-256', bytes))
  return { type: 'file', uri: `data:${mediaType};base64,${data}`, mediaType, sha256 }
}

/** The content of an MCP tool result, as journal parts. */
export async function toParts(result: {
  content?: unknown[]
  structuredContent?: unknown
}): Promise<Part[]> {
  const parts: Part[] = []
  for (const block of (result.content ?? []) as Content[]) {
    switch (block.type) {
      case 'text':
        parts.push({ type: 'text', text: block.text })
        break
      case 'image':
      case 'audio':
        parts.push(await dataPart(block.data, block.mimeType))
        break
      case 'resource_link':
        parts.push({ type: 'text', text: `Resource: ${block.name ?? block.uri} (${block.uri})` })
        break
      case 'resource':
        if (block.resource.text !== undefined) {
          parts.push({ type: 'text', text: block.resource.text })
        } else if (block.resource.blob !== undefined) {
          parts.push(
            await dataPart(
              block.resource.blob,
              block.resource.mimeType ?? 'application/octet-stream',
            ),
          )
        }
        break
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push({ type: 'text', text: JSON.stringify(result.structuredContent) })
  }
  return parts
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

type CallResult = { content?: unknown[]; structuredContent?: unknown; isError?: boolean }
type InputRequired = { inputRequests?: Record<string, unknown>; requestState?: string }

/**
 * Where the answer to a question goes, kept as the `state` of its `tool_question` item. `retry`:
 * the server asked by answering the call with `input_required` (MCP 2026-07-28), and the answer
 * travels on a new call with the server's `requestState`, over any connection. `connection`: the
 * server asked through a request on the open connection (MCP 2025), and the answer can reach it
 * only on that connection, while the call it belongs to still runs.
 */
type AnswerRoute = { via: 'retry'; requestState?: string } | { via: 'connection' }

const routeOf = (state: unknown): AnswerRoute | undefined => {
  const via = (state as { via?: unknown } | null)?.via
  return via === 'retry' || via === 'connection' ? (state as AnswerRoute) : undefined
}

/** Rounds of `input_required` that carry no question, retried at once, before the call fails. */
const STATE_ONLY_ROUNDS = 10

/**
 * A call on a 2025 server that asked the person through the connection: the call still runs, and
 * the question waits for its answer here.
 */
type LiveCall = {
  input: Record<string, unknown>
  result: Promise<CallResult>
  controller: AbortController
  asked?: { id: string; elicitation: McpElicitation; answer: (answer: McpAnswer) => void }
  /** Wakes the run that follows the call when a question arrives. */
  wake?: () => void
}

function elicitationOf(params: Record<string, unknown>): McpElicitation {
  const message = typeof params['message'] === 'string' ? params['message'] : ''
  return params['mode'] === 'url'
    ? { message, mode: 'url', url: String(params['url']) }
    : {
        message,
        mode: 'form',
        schema: (params['requestedSchema'] ?? {}) as Record<string, unknown>,
      }
}

/** The answer given under `key`, or dismissed when the person gave none that reads as one. */
function answerOf(answers: unknown, key: string): McpAnswer {
  const answer = (answers as Record<string, unknown> | null)?.[key] as
    | { action?: unknown; content?: unknown }
    | undefined
  if (answer?.action === 'decline') return { action: 'decline' }
  if (answer?.action !== 'accept') return { action: 'cancel' }
  const content = answer.content
  return typeof content === 'object' && content !== null
    ? { action: 'accept', content: content as Record<string, string> }
    : { action: 'accept' }
}

class Connection {
  readonly server: McpServer
  readonly #options: McpOptions
  #client: Client | null = null
  #connecting: Promise<Client> | null = null
  #tools: McpTool[] = []
  #closed = false
  /** The calls running on this server through the connection, by conversation and call. */
  readonly #live = new Map<string, LiveCall>()

  constructor(server: McpServer, options: McpOptions) {
    this.server = server
    this.#options = options
  }

  get tools(): McpTool[] {
    return this.#tools
  }

  #transport(): Transport {
    if ('transport' in this.server) return this.server.transport()
    return new StreamableHTTPClientTransport(new URL(this.server.url), {
      fetch: this.server.fetch,
    })
  }

  /** The connection, opened on demand; one attempt at a time. */
  async client(): Promise<Client> {
    if (this.#closed) throw new Error(`the MCP server ${this.server.name} is closed`)
    if (this.#client) return this.#client
    if (this.#connecting) return this.#connecting
    this.#connecting = (async () => {
      const questions = this.#options.questions === true
      const client = new Client(
        this.#options.clientInfo ?? { name: 'wic-agent-sdk', version: '0.0.0' },
        {
          versionNegotiation: { mode: 'auto' },
          // A question the server asks by answering a call is brought back to the harness.
          inputRequired: { autoFulfill: false },
          capabilities: {
            ...(questions ? { elicitation: { form: {}, url: {} } } : {}),
            ...(this.#options.apps === true
              ? { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] } } }
              : {}),
          },
          listChanged: {
            tools: {
              onChanged: (error, tools) => {
                if (!error && tools) this.#tools = tools as McpTool[]
              },
            },
          },
        },
      )
      if (questions) {
        client.setRequestHandler('elicitation/create', (request, context) =>
          this.#askThroughConnection(String(context.mcpReq.id), elicitationOf(request.params)),
        )
      }
      // The MCP client offers no addEventListener.
      // oxlint-disable-next-line unicorn/prefer-add-event-listener
      client.onclose = () => {
        if (this.#client !== client) return
        this.#client = null
        // The questions asked through this connection can no longer reach the server.
        this.#live.clear()
      }
      try {
        await client.connect(this.#transport())
        this.#tools = (await client.listTools()).tools as McpTool[]
        if (this.#closed) throw new Error('closed while connecting')
        this.#client = client
        return client
      } catch (error) {
        await client.close().catch(() => undefined)
        throw new Error(
          `connection to the MCP server ${this.server.name} failed: ${messageOf(error)}`,
          { cause: error },
        )
      } finally {
        this.#connecting = null
      }
    })()
    return this.#connecting
  }

  /**
   * A 2025 server asks through the connection while a call runs. The protocol does not say which
   * call asked, so the question goes to the earliest running call that is not already waiting on
   * one; with none, it is dismissed.
   */
  #askThroughConnection(id: string, elicitation: McpElicitation): Promise<McpAnswer> {
    const live = [...this.#live.values()].find((call) => !call.asked)
    if (!live) return Promise.resolve({ action: 'cancel' })
    return new Promise((answer) => {
      live.asked = { id, elicitation, answer }
      live.wake?.()
    })
  }

  /** Opens the connection if it is not open; a failure leaves it closed. */
  async reconnect() {
    if (!this.#closed && !this.#client) await this.client().catch(() => undefined)
  }

  async call(request: ToolRequest, name: string, signal: AbortSignal): Promise<ToolRun> {
    const key = `${request.conversationId}\n${request.callId}`
    const answered = request.answered
    const route = routeOf(answered?.state)
    if (answered && route?.via === 'connection') {
      const live = this.#live.get(key)
      if (!live) {
        return failed(
          `The MCP server ${this.server.name} can no longer get the answer: the connection its question came through closed.`,
        )
      }
      if (live.asked) {
        live.asked.answer(answerOf(answered.answer, live.asked.id))
        delete live.asked
      }
      return this.#settled(await this.#follow(key, live, name, signal))
    }
    // A call run again before its earlier run ended, under the same identifier, follows that run.
    const running = this.#live.get(key)
    if (running) return this.#settled(await this.#follow(key, running, name, signal))

    // A connection dropped between two calls reopens here. A drop during the call is not retried,
    // because the call may already have acted.
    const client = await this.client()
    let retry: { inputResponses?: Record<string, McpAnswer>; requestState?: string } = {}
    if (answered && route?.via === 'retry') {
      const asked = isMcpQuestion(answered.question) ? Object.keys(answered.question.requests) : []
      retry = {
        ...(asked.length > 0
          ? {
              inputResponses: Object.fromEntries(
                asked.map((k) => [k, answerOf(answered.answer, k)]),
              ),
            }
          : {}),
        ...(route.requestState !== undefined ? { requestState: route.requestState } : {}),
      }
    }
    for (let round = 0; ; round++) {
      const controller = new AbortController()
      const input = (request.input ?? {}) as Record<string, unknown>
      const params = { name, arguments: input, ...retry }
      const live: LiveCall = {
        input,
        controller,
        result: client.callTool(params, {
          signal: controller.signal,
          allowInputRequired: true,
        }) as Promise<CallResult>,
      }
      // Kept until the call ends, so that a question asked through the connection finds it.
      live.result.catch(() => undefined)
      this.#live.set(key, live)
      const run = await this.#follow(key, live, name, signal)
      if (!('inputRequired' in run)) return run
      const { inputRequests = {}, requestState } = run.inputRequired
      const requests: Record<string, McpElicitation> = {}
      for (const [id, entry] of Object.entries(inputRequests)) {
        const asked = entry as { method?: unknown; params?: Record<string, unknown> }
        if (asked.method !== 'elicitation/create' || this.#options.questions !== true) {
          return failed(
            `The MCP server ${this.server.name} asked for ${String(asked.method)}, which this client does not offer.`,
          )
        }
        requests[id] = elicitationOf(asked.params ?? {})
      }
      const state: AnswerRoute = {
        via: 'retry',
        ...(requestState !== undefined ? { requestState } : {}),
      }
      if (Object.keys(requests).length > 0) {
        const question: McpQuestion = {
          type: 'mcp_elicitation',
          server: this.server.name,
          tool: name,
          requests,
        }
        return { type: 'question', question, state }
      }
      if (round >= STATE_ONLY_ROUNDS) {
        return failed(`The MCP server ${this.server.name} kept asking the call to come back.`)
      }
      retry = requestState !== undefined ? { requestState } : {}
    }
  }

  /**
   * Waits for the call to end or to ask a question through the connection. The run's signal stops
   * the call only while the run waits for it: once a question ends the run, the call keeps running
   * on the connection.
   */
  async #follow(
    key: string,
    live: LiveCall,
    name: string,
    signal: AbortSignal,
  ): Promise<ToolRun | { inputRequired: InputRequired }> {
    const abort = () => live.controller.abort()
    signal.addEventListener('abort', abort)
    try {
      const asked = await new Promise<boolean>((resolve) => {
        live.wake = () => resolve(true)
        live.result.then(
          () => resolve(false),
          () => resolve(false),
        )
        if (live.asked) resolve(true)
      })
      delete live.wake
      if (asked && live.asked) {
        const question: McpQuestion = {
          type: 'mcp_elicitation',
          server: this.server.name,
          tool: name,
          requests: { [live.asked.id]: live.asked.elicitation },
        }
        return { type: 'question', question, state: { via: 'connection' } satisfies AnswerRoute }
      }
      this.#live.delete(key)
      let result: CallResult
      try {
        result = await live.result
      } catch (error) {
        throw new Error(`the MCP call ${this.server.name}/${name} broke off: ${messageOf(error)}`, {
          cause: error,
        })
      }
      if (isInputRequiredResult(result)) return { inputRequired: result }
      const display = this.#display(name, live.input, result)
      // The structured content of a result that has a page is for the page alone.
      const output = await toParts(display ? { content: result.content ?? [] } : result)
      return {
        type: 'done',
        output,
        ...(result.isError ? { isError: true } : {}),
        ...(display ? { display } : {}),
      }
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  /** What the page of the tool is shown with, when the application shows pages and it has one. */
  #display(name: string, input: Record<string, unknown>, result: CallResult) {
    if (this.#options.apps !== true) return undefined
    const tool = this.#tools.find((t) => t.name === name)
    const resourceUri = tool && pageOf(tool)
    if (!tool || !resourceUri) return undefined
    return {
      type: 'mcp_app',
      server: this.server.name,
      resourceUri,
      tool,
      input,
      result: result as McpAppDisplay['result'],
    } satisfies McpAppDisplay
  }

  /** The connection for a request of a page, or why there is none. */
  async #forPage(): Promise<Client | McpAppFailure> {
    const server = this.server.name
    if (this.#options.apps !== true) {
      return {
        _tag: 'AppsNotEnabled',
        server,
        message: `The MCP server ${server} was not told that this client shows pages.`,
      }
    }
    try {
      return await this.client()
    } catch (error) {
      return { _tag: 'ServerUnreachable', server, message: messageOf(error) }
    }
  }

  /** A failure of a request that reached the server, told apart by whether the server answered. */
  #failed(error: unknown): McpAppFailure {
    const server = this.server.name
    const code = (error as { code?: unknown } | null)?.code
    return typeof code === 'number'
      ? { _tag: 'ServerError', server, code, message: messageOf(error) }
      : { _tag: 'ConnectionLost', server, message: messageOf(error) }
  }

  async readPage(uri: string): Promise<McpAppPage | McpAppFailure> {
    const client = await this.#forPage()
    if (!(client instanceof Client)) return client
    const server = this.server.name
    const notAPage = (message: string): McpAppFailure => ({
      _tag: 'NotAPage',
      server,
      uri,
      message,
    })
    if (!uri.startsWith('ui://')) return notAPage(`${uri} is not the address of a page.`)
    let read: { contents: unknown[] }
    try {
      read = await client.readResource({ uri })
    } catch (error) {
      return this.#failed(error)
    }
    type Contents = {
      uri?: string
      mimeType?: string
      text?: string
      blob?: string
      _meta?: { ui?: McpUiResourceMeta }
    }
    const contents = read.contents as Contents[]
    const entry = contents.find((c) => c.uri === uri) ?? contents[0]
    if (!entry) return notAPage(`The MCP server ${server} gave nothing for ${uri}.`)
    if (entry.mimeType?.replaceAll(' ', '').toLowerCase() !== RESOURCE_MIME_TYPE) {
      return notAPage(`${uri} is of type ${String(entry.mimeType)}, not ${RESOURCE_MIME_TYPE}.`)
    }
    let html: string
    if (typeof entry.text === 'string') html = entry.text
    else if (typeof entry.blob === 'string') {
      try {
        const bytes = Uint8Array.from(atob(entry.blob), (c) => c.charCodeAt(0))
        html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        return notAPage(`${uri} is not text in UTF-8.`)
      }
    } else return notAPage(`${uri} has no content.`)
    const ui = entry._meta?.ui ?? {}
    const { csp, refused } = checkCsp(ui.csp)
    return {
      server,
      uri,
      html,
      csp,
      refused,
      permissions: permissionsOf(ui.permissions),
      ...(typeof ui.domain === 'string' ? { domain: ui.domain } : {}),
      ...(typeof ui.prefersBorder === 'boolean' ? { prefersBorder: ui.prefersBorder } : {}),
      ...(Array.isArray(ui.availableDisplayModes)
        ? { displayModes: ui.availableDisplayModes }
        : {}),
      ...(typeof ui.preferredDisplayMode === 'string'
        ? { preferredDisplayMode: ui.preferredDisplayMode }
        : {}),
    }
  }

  /** Why a tool is not offered to pages, or `true` when it is. */
  #offeredToPages(name: string): true | McpAppFailure {
    const tool = this.#tools.find((t) => t.name === name)
    if (tool && offered(this.server, name) && visibilityOf(tool).includes('app')) return true
    return {
      _tag: 'NotOfferedToPages',
      server: this.server.name,
      tool: name,
      message: `The MCP server ${this.server.name} does not offer ${name} to its pages.`,
    }
  }

  async offers(tool: string): Promise<true | McpAppFailure> {
    const client = await this.#forPage()
    return client instanceof Client ? this.#offeredToPages(tool) : client
  }

  async forward(request: PageRequest, signal?: AbortSignal): Promise<unknown> {
    const client = await this.#forPage()
    if (!(client instanceof Client)) return client
    const options = signal ? { signal } : {}
    try {
      switch (request.method) {
        case 'tools/call': {
          const { name } = request.params
          const refusal = this.#offeredToPages(name)
          if (refusal !== true) return refusal
          return await client.callTool({ name, arguments: request.params.arguments ?? {} }, options)
        }
        case 'resources/read':
          return await client.readResource(request.params, options)
        case 'resources/list':
          return await client.listResources(request.params, options)
        case 'resources/templates/list':
          return await client.listResourceTemplates(request.params, options)
        case 'prompts/list':
          return await client.listPrompts(request.params, options)
      }
    } catch (error) {
      return this.#failed(error)
    }
  }

  /** A call followed on the connection never asks to come back: that belongs to 2026 servers. */
  #settled(run: ToolRun | { inputRequired: InputRequired }): ToolRun {
    return 'inputRequired' in run
      ? failed(`The MCP server ${this.server.name} answered in a way this client cannot follow.`)
      : run
  }

  async close() {
    this.#closed = true
    this.#live.clear()
    await this.#client?.close().catch(() => undefined)
    this.#client = null
  }
}

const failed = (text: string): ToolRun => ({
  type: 'done',
  output: [{ type: 'text', text }],
  isError: true,
})

const unknownServer = (server: string): McpAppFailure => ({
  _tag: 'UnknownServer',
  server,
  message: `No MCP server is named ${server}.`,
})

function offered(server: McpServer, name: string) {
  if (server.allow && !server.allow.includes(name)) return false
  return !server.deny?.includes(name)
}

/**
 * Connects the servers and serves their tools. A server that cannot be reached does not hold the
 * others back: `reconnect` tries it again, and its tools appear once it answers. A call to a tool
 * whose server dropped reopens that connection first. The SDK never authenticates: an HTTP server
 * is reached only through the `fetch` it is given.
 */
export async function connectMcp(
  servers: readonly McpServer[],
  options: McpOptions = {},
): Promise<McpTools> {
  const connections = servers.map((server) => new Connection(server, options))
  await Promise.all(connections.map((c) => c.client().catch(() => undefined)))
  const tools = () =>
    connections.flatMap((connection) => {
      const { server } = connection
      return connection.tools
        .filter((t) => offered(server, t.name) && visibilityOf(t).includes('model'))
        .map((t) => ({
          connection,
          tool: t.name,
          spec: {
            name: `${server.name}${SEPARATOR}${t.name}`,
            description: t.description ?? t.name,
            inputSchema: t.inputSchema,
            modes: ['awaited'],
            annotations: annotations(t.annotations),
            ...(server.meta ? { meta: server.meta } : {}),
          } satisfies ToolSpec,
        }))
    })
  const named = (server: string) => connections.find((c) => c.server.name === server)
  return {
    apps: {
      readPage: async (server, uri) =>
        (await named(server)?.readPage(uri)) ?? unknownServer(server),
      offers: async (server, tool) => (await named(server)?.offers(tool)) ?? unknownServer(server),
      forward: async (server, request, signal) => {
        const connection = named(server)
        if (!connection) return unknownServer(server)
        return (await connection.forward(request, signal)) as PageResult<(typeof request)['method']>
      },
    },
    list: () => Effect.sync(() => tools().map((t) => t.spec)),
    run: (request) =>
      Effect.tryPromise({
        try: (signal) => {
          const found = tools().find((t) => t.spec.name === request.tool)
          if (!found) throw new Error(`no MCP tool is named ${request.tool}`)
          return found.connection.call(request, found.tool, signal)
        },
        catch: (error) => new ToolFailed({ message: messageOf(error) }),
      }),
    reconnect: async () => {
      await Promise.all(connections.map((c) => c.reconnect()))
    },
    close: async () => {
      await Promise.all(connections.map((c) => c.close()))
    },
  }
}

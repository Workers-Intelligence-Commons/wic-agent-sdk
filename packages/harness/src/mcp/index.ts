// MCP servers as a tools port. Each connection opens on demand, negotiates the protocol version,
// lists the server's tools, and reopens after a disconnection; a broken connection gives the call an
// error result and never fails the turn. This file uses only web-standard APIs: launching a local
// server over stdio is in `./node`.
//
// The application holds the connections, not the harness, and keeps them as long as it wants.

import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client'
import { Effect } from 'effect'

import { ToolFailed } from '../failures.ts'
import type { Meta, Part } from '../journal.ts'
import type { ToolRequest, ToolRun, ToolsPort } from '../ports.ts'
import type { ToolAnnotations, ToolSpec } from '../tools.ts'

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
 * A question an MCP server asks the person while one of its tools runs (MCP elicitation). In the
 * form mode, `schema` is the JSON schema of the answer; in the URL mode, the person opens `url`.
 */
export type McpQuestion = {
  server: string
  /**
   * The calls running on that server when it asked. The protocol does not say which one asked, so
   * when several run at once, the application tells them apart or asks about all of them.
   */
  calls: readonly { conversationId: string; callId: string; tool: string }[]
  message: string
} & ({ mode: 'form'; schema: Record<string, unknown> } | { mode: 'url'; url: string })

/** The person's answer: accepted with the content the form asked for, declined, or dismissed. */
export type McpAnswer =
  | { action: 'accept'; content?: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' }

export type McpOptions = {
  /** The identity announced to the servers. */
  clientInfo?: { name: string; version: string }
  /**
   * Brings a server's question to the person and returns the answer; the tool call waits for it.
   * Without it, the servers are told that this client cannot ask the person anything.
   */
  elicit?: (question: McpQuestion) => Promise<McpAnswer>
}

/** The tools of every server, and a way to close the connections. */
export type McpTools = ToolsPort & {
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

type McpTool = {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: ToolAnnotations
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

class Connection {
  readonly server: McpServer
  readonly #options: McpOptions
  #client: Client | null = null
  #connecting: Promise<Client> | null = null
  #tools: McpTool[] = []
  #closed = false
  /** The calls running on this server, which a question it asks may belong to. */
  readonly #running = new Set<McpQuestion['calls'][number]>()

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
      const client = new Client(
        this.#options.clientInfo ?? { name: 'wic-agent-sdk', version: '0.0.0' },
        {
          versionNegotiation: { mode: 'auto' },
          ...(this.#options.elicit ? { capabilities: { elicitation: { form: {}, url: {} } } } : {}),
          listChanged: {
            tools: {
              onChanged: (error, tools) => {
                if (!error && tools) this.#tools = tools as McpTool[]
              },
            },
          },
        },
      )
      const elicit = this.#options.elicit
      if (elicit) {
        client.setRequestHandler('elicitation/create', async (request) => {
          const { params } = request
          const base = {
            server: this.server.name,
            calls: [...this.#running],
            message: params.message,
          }
          return elicit(
            params.mode === 'url'
              ? { ...base, mode: 'url', url: params.url }
              : { ...base, mode: 'form', schema: params.requestedSchema },
          )
        })
      }
      // The MCP client offers no addEventListener.
      // oxlint-disable-next-line unicorn/prefer-add-event-listener
      client.onclose = () => {
        if (this.#client === client) this.#client = null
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

  /** Opens the connection if it is not open; a failure leaves it closed. */
  async reconnect() {
    if (!this.#closed && !this.#client) await this.client().catch(() => undefined)
  }

  async call(request: ToolRequest, name: string, signal: AbortSignal): Promise<ToolRun> {
    // A connection dropped between two calls reopens here. A drop during the call is not retried,
    // because the call may already have acted.
    const client = await this.client()
    const input = request.input
    const running = { conversationId: request.conversationId, callId: request.callId, tool: name }
    this.#running.add(running)
    let result
    try {
      result = await client.callTool(
        { name, arguments: (input ?? {}) as Record<string, unknown> },
        { signal },
      )
    } catch (error) {
      throw new Error(`the MCP call ${this.server.name}/${name} broke off: ${messageOf(error)}`, {
        cause: error,
      })
    } finally {
      this.#running.delete(running)
    }
    const output = await toParts(result)
    return { type: 'done', output, ...(result.isError ? { isError: true } : {}) }
  }

  async close() {
    this.#closed = true
    await this.#client?.close().catch(() => undefined)
    this.#client = null
  }
}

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
        .filter((t) => offered(server, t.name))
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
  return {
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

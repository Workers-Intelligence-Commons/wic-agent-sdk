// What the two sides of MCP Apps share: the data a tool result keeps for its page, the requests a
// page sends to the server it came from, the failures of those requests, and the checks on what a
// server declares. The application carries these values between the place that holds the MCP
// connections and the place that shows the page, so every type here is JSON.

import type {
  CallToolResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ReadResourceResult,
} from '@modelcontextprotocol/client'
import type {
  McpUiDisplayMode,
  McpUiResourceCsp,
  McpUiResourcePermissions,
} from '@modelcontextprotocol/ext-apps/app-bridge'

/** The identifier under which a client announces MCP Apps to a server. */
export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui'

/** A tool as its server lists it, with the metadata that MCP Apps reads. */
export type McpAppTool = {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
}

/**
 * The `display` of the `tool_result` of a call to a tool that has a page: everything the page is
 * shown with. The journal keeps it, so a page can be shown again from the journal alone, after
 * the server changed its tools or closed. The model never receives it.
 */
export type McpAppDisplay = {
  type: 'mcp_app'
  /** The name of the server connection the tool belongs to, which the page may call back. */
  server: string
  /** The page to read from that server with `readPage`. */
  resourceUri: string
  /** The tool as the server listed it when the call ran. */
  tool: McpAppTool
  /** The arguments the server received. */
  input: Record<string, unknown>
  /** The result as the server gave it, with the `structuredContent` and `_meta` that only the page reads. */
  result: CallToolResult
}

/** Whether the `display` of a journal item is the data of an MCP Apps page. */
export const isMcpAppDisplay = (display: unknown): display is McpAppDisplay =>
  typeof display === 'object' &&
  display !== null &&
  (display as { type?: unknown }).type === 'mcp_app'

/** Who may call a tool: `model` for the agent, `app` for the pages of its own server. */
export type McpAppVisibility = 'model' | 'app'

/** The visibility a tool declares, with the default MCP Apps gives a tool that declares none. */
export function visibilityOf(tool: Pick<McpAppTool, '_meta'>): readonly McpAppVisibility[] {
  const ui = tool._meta?.['ui'] as { visibility?: unknown } | undefined
  const declared = ui?.visibility
  if (!Array.isArray(declared)) return ['model', 'app']
  return declared.filter((v): v is McpAppVisibility => v === 'model' || v === 'app')
}

/**
 * What a page asks of the server it came from. The application brings it to where the MCP
 * connections live and hands it to `apps.forward`, after deciding whether it may run.
 */
export type PageRequest =
  | { method: 'tools/call'; params: { name: string; arguments?: Record<string, unknown> } }
  | { method: 'resources/read'; params: { uri: string } }
  | { method: 'resources/list'; params?: { cursor?: string } }
  | { method: 'resources/templates/list'; params?: { cursor?: string } }
  | { method: 'prompts/list'; params?: { cursor?: string } }

/** The server's answer to a `PageRequest`, by method. */
export type PageResult<M extends PageRequest['method'] = PageRequest['method']> = {
  'tools/call': CallToolResult
  'resources/read': ReadResourceResult
  'resources/list': ListResourcesResult
  'resources/templates/list': ListResourceTemplatesResult
  'prompts/list': ListPromptsResult
}[M]

/**
 * Why a request of a page, or the reading of a page, failed. `message` is for a reader; the tag is
 * what a caller checks.
 *
 * - `UnknownServer`: no connection has that name. Nothing was sent.
 * - `AppsNotEnabled`: the connections were made without `apps`, so the servers were not told that
 *   pages are shown. Nothing was sent.
 * - `ServerUnreachable`: the connection could not open. Nothing was sent.
 * - `NotOfferedToPages`: the server does not offer that tool to pages, or the application's
 *   `allow` and `deny` leave it out. Nothing was sent.
 * - `NotAPage`: the server answered, but not with a page of MCP Apps.
 * - `ServerError`: the server answered the request with an error.
 * - `ConnectionLost`: the request was sent and no answer came. A tool call may have acted.
 */
export type McpAppFailure =
  | { _tag: 'UnknownServer'; server: string; message: string }
  | { _tag: 'AppsNotEnabled'; server: string; message: string }
  | { _tag: 'ServerUnreachable'; server: string; message: string }
  | { _tag: 'NotOfferedToPages'; server: string; tool: string; message: string }
  | { _tag: 'NotAPage'; server: string; uri: string; message: string }
  | { _tag: 'ServerError'; server: string; code: number; message: string }
  | { _tag: 'ConnectionLost'; server: string; message: string }

const FAILURE_TAGS: ReadonlySet<string> = new Set([
  'UnknownServer',
  'AppsNotEnabled',
  'ServerUnreachable',
  'NotOfferedToPages',
  'NotAPage',
  'ServerError',
  'ConnectionLost',
])

export const isMcpAppFailure = (value: unknown): value is McpAppFailure =>
  typeof value === 'object' &&
  value !== null &&
  FAILURE_TAGS.has(String((value as { _tag?: unknown })._tag))

/** The directives of a page's content policy whose addresses its server declares. */
export type CspDirective = keyof McpUiResourceCsp

const DIRECTIVES: readonly CspDirective[] = [
  'connectDomains',
  'resourceDomains',
  'frameDomains',
  'baseUriDomains',
]

/**
 * An address the server declared that the SDK refused. `not_an_origin`: it is more or less than a
 * scheme, a host and a port, or holds a character that would change the content policy it goes
 * into. `unsupported_scheme`: its scheme is neither `https` nor `wss`.
 */
export type RefusedAddress = {
  directive: CspDirective
  address: string
  reason: 'not_an_origin' | 'unsupported_scheme'
}

/**
 * A page of MCP Apps, read from its server and checked, ready for the application to show. `csp`
 * holds only the declared addresses that passed the check, each as an origin; `refused` lists the
 * others. The application builds the frame and its content policy from these, and grants none of
 * `permissions` unless it chooses to.
 */
export type McpAppPage = {
  server: string
  uri: string
  html: string
  csp: Required<McpUiResourceCsp>
  refused: RefusedAddress[]
  /** What the page asks for, as its server declared it. */
  permissions: McpUiResourcePermissions
  /** The origin the server would like the page to have; the application decides. */
  domain?: string
  prefersBorder?: boolean
  displayModes?: McpUiDisplayMode[]
  preferredDisplayMode?: McpUiDisplayMode
}

// An origin: a scheme, a host or a wildcard on its leftmost label, and a port. Nothing else may
// follow, so a declared address cannot add a directive or a source to the content policy.
const ORIGIN =
  /^([a-z][a-z0-9+.-]*):\/\/((?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(:\d{1,5})?\/?$/u
const SCHEMES: ReadonlySet<string> = new Set(['https', 'wss'])

/** An address as an origin, or why it is refused. */
export function checkAddress(
  address: unknown,
): { origin: string } | { reason: RefusedAddress['reason'] } {
  if (typeof address !== 'string') return { reason: 'not_an_origin' }
  const match = ORIGIN.exec(address.toLowerCase())
  if (!match) return { reason: 'not_an_origin' }
  const [, scheme = '', host = '', port = ''] = match
  if (!SCHEMES.has(scheme)) return { reason: 'unsupported_scheme' }
  return { origin: `${scheme}://${host}${port}` }
}

/** The addresses a page declares, split into those that pass and those refused. */
export function checkCsp(declared: unknown): {
  csp: Required<McpUiResourceCsp>
  refused: RefusedAddress[]
} {
  const csp = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } as {
    [D in CspDirective]: string[]
  }
  const refused: RefusedAddress[] = []
  const source = (typeof declared === 'object' && declared !== null ? declared : {}) as Record<
    string,
    unknown
  >
  for (const directive of DIRECTIVES) {
    const list = source[directive]
    if (list === undefined) continue
    for (const address of Array.isArray(list) ? list : [list]) {
      const checked = checkAddress(address)
      if ('origin' in checked) {
        if (!csp[directive].includes(checked.origin)) csp[directive].push(checked.origin)
      } else {
        refused.push({ directive, address: String(address), reason: checked.reason })
      }
    }
  }
  return { csp, refused }
}

const PERMISSIONS: readonly (keyof McpUiResourcePermissions)[] = [
  'camera',
  'microphone',
  'geolocation',
  'clipboardWrite',
]

/** The permissions a page declares, limited to those MCP Apps defines. */
export function permissionsOf(declared: unknown): McpUiResourcePermissions {
  const source = (typeof declared === 'object' && declared !== null ? declared : {}) as Record<
    string,
    unknown
  >
  return Object.fromEntries(PERMISSIONS.filter((p) => source[p] !== undefined).map((p) => [p, {}]))
}

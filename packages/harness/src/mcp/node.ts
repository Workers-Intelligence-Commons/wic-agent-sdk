// Launching a local MCP server over stdio, which needs Node. The rest of the MCP part uses only
// web-standard APIs.

import type { Transport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

export type StdioServer = {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
}

/** A transport for `McpServer.transport`: each connection starts a new process. */
export const stdioServer =
  (server: StdioServer): (() => Transport) =>
  () =>
    new StdioClientTransport({
      command: server.command,
      ...(server.args ? { args: server.args } : {}),
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.env ? { env: server.env } : {}),
      stderr: 'pipe',
    })

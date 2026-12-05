// Node entry point: the ACP agent talks to the editor that launched it over standard input and
// output. The clock and the identifiers of new conversations come from here, outside the harness.

import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'

import * as acp from '@agentclientprotocol/sdk'

import { type AcpAgentOptions, acpAgent } from './index.ts'

/** The ACP stream over this process's standard input and output. */
export function stdioStream(): acp.Stream {
  return acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  )
}

/**
 * Serves the agent to the editor over standard input and output, until the editor closes the
 * connection. Without `now` and `newConversationId`, the system clock and random identifiers are
 * used. Standard output carries the protocol, so nothing else may write to it.
 */
export async function serveStdio(
  options: Omit<AcpAgentOptions, 'now' | 'newConversationId'> &
    Partial<Pick<AcpAgentOptions, 'now' | 'newConversationId'>>,
): Promise<void> {
  const connection = acpAgent({
    now: () => new Date().toISOString(),
    newConversationId: () => randomUUID(),
    ...options,
  }).connect(stdioStream())
  await connection.closed
}

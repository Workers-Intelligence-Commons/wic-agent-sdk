// Routing of tool calls to the editor's files and terminal. The SDK declares no such tool: the
// application declares its own and names, for each, the editor operation that carries it out. A
// routed call runs nowhere inside the harness: it is reported as running, and the ACP agent brings
// its outcome back as an input once the editor has answered.

import { ToolFailed, type ToolsPort, type ToolSpec } from '@workers-intelligence-commons/harness'
import { Effect } from 'effect'

/**
 * What the editor can do for a tool, and the input each operation reads:
 * - `read_text_file`: `{ path: string, line?: integer ≥ 1, limit?: integer ≥ 1 }`;
 * - `write_text_file`: `{ path: string, content: string }`;
 * - `run_command`: `{ command: string, args?: string[], cwd?: string }`.
 * A relative path or `cwd` is taken from the session's working folder.
 */
export type EditorOperation = 'read_text_file' | 'write_text_file' | 'run_command'

/** Tool names the application routes to the editor, with the operation each one uses. */
export type EditorRoutes = Readonly<Record<string, EditorOperation>>

/** What the editor offers, from the capabilities it announced at `initialize`. */
export type EditorCapabilities = {
  readTextFile: boolean
  writeTextFile: boolean
  terminal: boolean
  /** The editor can show a form to the person, which `ask_user` uses beyond yes-or-no and choices. */
  forms: boolean
}

export const NO_EDITOR_CAPABILITIES: EditorCapabilities = {
  readTextFile: false,
  writeTextFile: false,
  terminal: false,
  forms: false,
}

/** Whether the editor announced what the operation needs. */
export function editorOffers(capabilities: EditorCapabilities, operation: EditorOperation) {
  switch (operation) {
    case 'read_text_file':
      return capabilities.readTextFile
    case 'write_text_file':
      return capabilities.writeTextFile
    case 'run_command':
      return capabilities.terminal
  }
}

/** A routed call, with its input checked. */
export type EditorCall =
  | { operation: 'read_text_file'; path: string; line?: number; limit?: number }
  | { operation: 'write_text_file'; path: string; content: string }
  | { operation: 'run_command'; command: string; args: string[]; cwd?: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const positive = (value: unknown) =>
  value === undefined || (Number.isInteger(value) && (value as number) >= 1)

/** The call in a routed tool's input, or why the input does not make one. */
export function readEditorCall(
  operation: EditorOperation,
  input: unknown,
): EditorCall | { error: string } {
  if (!isRecord(input)) return { error: 'The input must be an object.' }
  switch (operation) {
    case 'read_text_file':
      if (typeof input.path !== 'string') return { error: 'The path must be text.' }
      if (!positive(input.line) || !positive(input.limit))
        return { error: 'line and limit must be whole numbers from 1.' }
      return {
        operation,
        path: input.path,
        ...(input.line === undefined ? {} : { line: input.line as number }),
        ...(input.limit === undefined ? {} : { limit: input.limit as number }),
      }
    case 'write_text_file':
      if (typeof input.path !== 'string' || typeof input.content !== 'string')
        return { error: 'The path and the content must be text.' }
      return { operation, path: input.path, content: input.content }
    case 'run_command': {
      const args = input.args ?? []
      if (typeof input.command !== 'string') return { error: 'The command must be text.' }
      if (!Array.isArray(args) || !args.every((a) => typeof a === 'string'))
        return { error: 'args must be a list of text.' }
      if (input.cwd !== undefined && typeof input.cwd !== 'string')
        return { error: 'cwd must be text.' }
      return {
        operation,
        command: input.command,
        args,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      }
    }
  }
}

/**
 * A tools port for the application's tools that the editor carries out: it lists `specs`, and
 * reports every call to one of them as running. Give the same tool names to `editorRoutes` of
 * `acpAgent`, which routes them.
 */
export function editorToolsPort(specs: readonly ToolSpec[]): ToolsPort {
  return {
    list: () => Effect.succeed(specs),
    run: (request) =>
      specs.some((s) => s.name === request.tool)
        ? Effect.succeed({ type: 'running' })
        : Effect.fail(new ToolFailed({ message: `No tool named ${request.tool}.` })),
  }
}

// Tools that act through the editor: its files and its terminal. They run nowhere inside the
// harness: each call is reported as running, and the ACP agent brings its outcome back as an input
// once the editor has answered.

import {
  type Part,
  ToolFailed,
  type ToolsPort,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'
import { Effect } from 'effect'

export const READ_TEXT_FILE_TOOL = 'read_text_file'
export const WRITE_TEXT_FILE_TOOL = 'write_text_file'
export const RUN_COMMAND_TOOL = 'run_command'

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

export const readTextFileSpec: ToolSpec = {
  name: READ_TEXT_FILE_TOOL,
  description: 'Read a text file through the editor, including changes not saved yet.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path, or relative to the working folder.' },
      line: { type: 'integer', minimum: 1, description: 'First line to read.' },
      limit: { type: 'integer', minimum: 1, description: 'Number of lines to read.' },
    },
    required: ['path'],
  },
  modes: ['awaited'],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}

export const writeTextFileSpec: ToolSpec = {
  name: WRITE_TEXT_FILE_TOOL,
  description: 'Write a text file through the editor, which shows the change.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path, or relative to the working folder.' },
      content: { type: 'string', description: 'The whole new content of the file.' },
    },
    required: ['path', 'content'],
  },
  modes: ['awaited'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
}

export const runCommandSpec: ToolSpec = {
  name: RUN_COMMAND_TOOL,
  description: 'Run a command in a terminal of the editor, wait for it to end, and get its output.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      args: { type: 'array', items: { type: 'string' } },
      cwd: { type: 'string', description: 'Folder to run in; the working folder by default.' },
    },
    required: ['command'],
  },
  modes: ['awaited'],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
}

/** The tools an editor with these capabilities can run. */
export function editorToolSpecs(capabilities: EditorCapabilities): ToolSpec[] {
  return [
    ...(capabilities.readTextFile ? [readTextFileSpec] : []),
    ...(capabilities.writeTextFile ? [writeTextFileSpec] : []),
    ...(capabilities.terminal ? [runCommandSpec] : []),
  ]
}

export const isEditorTool = (name: string) =>
  name === READ_TEXT_FILE_TOOL || name === WRITE_TEXT_FILE_TOOL || name === RUN_COMMAND_TOOL

/** A call to an editor tool, with its input checked. */
export type EditorCall =
  | { tool: typeof READ_TEXT_FILE_TOOL; path: string; line?: number; limit?: number }
  | { tool: typeof WRITE_TEXT_FILE_TOOL; path: string; content: string }
  | { tool: typeof RUN_COMMAND_TOOL; command: string; args: string[]; cwd?: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const positive = (value: unknown) =>
  value === undefined || (Number.isInteger(value) && (value as number) >= 1)

/** The call in a tool's input, or why the input does not make one. */
export function readEditorCall(tool: string, input: unknown): EditorCall | { error: string } {
  if (!isRecord(input)) return { error: 'The input must be an object.' }
  switch (tool) {
    case READ_TEXT_FILE_TOOL:
      if (typeof input.path !== 'string') return { error: 'The path must be text.' }
      if (!positive(input.line) || !positive(input.limit))
        return { error: 'line and limit must be whole numbers from 1.' }
      return {
        tool,
        path: input.path,
        ...(input.line === undefined ? {} : { line: input.line as number }),
        ...(input.limit === undefined ? {} : { limit: input.limit as number }),
      }
    case WRITE_TEXT_FILE_TOOL:
      if (typeof input.path !== 'string' || typeof input.content !== 'string')
        return { error: 'The path and the content must be text.' }
      return { tool, path: input.path, content: input.content }
    case RUN_COMMAND_TOOL: {
      const args = input.args ?? []
      if (typeof input.command !== 'string') return { error: 'The command must be text.' }
      if (!Array.isArray(args) || !args.every((a) => typeof a === 'string'))
        return { error: 'args must be a list of text.' }
      if (input.cwd !== undefined && typeof input.cwd !== 'string')
        return { error: 'cwd must be text.' }
      return {
        tool,
        command: input.command,
        args,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      }
    }
    default:
      return { error: `No editor tool named ${tool}.` }
  }
}

const errorOutput = (text: string): Part[] => [{ type: 'text', text }]

/**
 * Tools port for the editor's tools, to combine with the application's own. A call with a valid
 * input is reported as running; an invalid one ends at once with an error the model can read.
 */
export function editorTools(capabilities: EditorCapabilities): ToolsPort {
  const specs = editorToolSpecs(capabilities)
  return {
    list: () => Effect.succeed(specs),
    run: (request) => {
      if (!specs.some((s) => s.name === request.tool))
        return Effect.fail(new ToolFailed({ message: `No tool named ${request.tool}.` }))
      const call = readEditorCall(request.tool, request.input)
      return Effect.succeed(
        'error' in call
          ? { type: 'done', output: errorOutput(call.error), isError: true }
          : { type: 'running' },
      )
    },
  }
}

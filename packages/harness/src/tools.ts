import type { CallMode, FreeText, JSONSchema, Meta, PresentedTool, ToolMode } from './journal.ts'

/** Vocabulary of MCP tool annotations, read by the permissions port. */
export type ToolAnnotations = {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** A tool as the application declares it. */
export type ToolSpec = {
  name: string
  description: string
  inputSchema: JSONSchema
  /** The ways the tool can be called; when both are listed, the model chooses at each call. */
  modes: readonly [CallMode, ...CallMode[]]
  annotations?: ToolAnnotations
  /** Free data set by the application, such as where the tool comes from. */
  meta?: Meta
}

/** The argument through which the model chooses a background call, when a tool allows both. */
export const BACKGROUND_ARGUMENT = 'background'

export const SAY_TOOL: ToolSpec = {
  name: 'say',
  description:
    'Say something to the person. Your other text is private: only what you pass here reaches them.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: 'What to say.' } },
    required: ['text'],
  },
  modes: ['awaited'],
}

export const SEARCH_TOOL: ToolSpec = {
  name: 'search_tools',
  description: 'Search for tools that can help, and get the description and input of each.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'What the tool should do.' } },
    required: ['query'],
  },
  modes: ['awaited'],
}

export const CALL_TOOL: ToolSpec = {
  name: 'call_tool',
  description: 'Call a tool found with search_tools, by its name, with its input.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name of the tool.' },
      input: { type: 'object', description: 'Input of the tool.' },
    },
    required: ['name', 'input'],
  },
  modes: ['awaited', 'background'],
}

/** The tool as the model sees it: a tool that allows both modes gets the background argument. */
export function presentTool(spec: ToolSpec): PresentedTool {
  const both = spec.modes.includes('awaited') && spec.modes.includes('background')
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: both ? withBackgroundArgument(spec.inputSchema) : spec.inputSchema,
    modes: [...spec.modes],
  }
}

function withBackgroundArgument(schema: JSONSchema): JSONSchema {
  const base = typeof schema === 'object' ? schema : { type: 'object' }
  const properties = (base.properties ?? {}) as Record<string, unknown>
  return {
    ...base,
    properties: {
      ...properties,
      [BACKGROUND_ARGUMENT]: {
        type: 'boolean',
        description:
          'Run in the background: you get a receipt at once and go on, and the outcome arrives later as a message.',
      },
    },
  }
}

/**
 * The tool list sent to the model for the whole conversation. In the open mode, the application's
 * tools are reached through search and call, so the list stays the same as tools are added.
 */
export function presentedTools(
  freeText: FreeText,
  toolMode: ToolMode,
  tools: readonly ToolSpec[],
): PresentedTool[] {
  const own = toolMode === 'open' ? [SEARCH_TOOL, CALL_TOOL] : tools
  return [...own, ...(freeText === 'private' ? [SAY_TOOL] : [])].map(presentTool)
}

/** How a call runs: the only mode its tool allows, or the model's choice when it allows both. */
export function callMode(tool: PresentedTool | undefined, input: unknown): CallMode {
  if (!tool || tool.modes.length === 0) return 'awaited'
  if (tool.modes.length === 1) return tool.modes[0] as CallMode
  const chosen =
    typeof input === 'object' && input !== null
      ? (input as Record<string, unknown>)[BACKGROUND_ARGUMENT]
      : undefined
  return chosen === true ? 'background' : 'awaited'
}

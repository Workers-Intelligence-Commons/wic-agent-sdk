import type {
  CallMode,
  FreeText,
  JSONSchema,
  PresentedTool,
  ToolMode,
  ToolSpec,
} from './journal.ts'

export type { ToolAnnotations, ToolSpec } from './journal.ts'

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
  description:
    'Call a tool found with search_tools, by its name, with its input. When the tool lists both modes, set background to true to run it in the background.',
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

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/** The tool a call reaches and the input it passes: in the open mode, the tool `call_tool` names. */
export function reachedTool(
  call: { tool: string; input: unknown },
  toolMode: ToolMode,
): { tool: string; input: unknown } {
  if (toolMode !== 'open' || call.tool !== CALL_TOOL.name) {
    return { tool: call.tool, input: call.input }
  }
  const input = asRecord(call.input) ?? {}
  return {
    tool: typeof input['name'] === 'string' ? input['name'] : '',
    input: input['input'] ?? {},
  }
}

export const allowsBoth = (modes: readonly CallMode[]) =>
  modes.includes('awaited') && modes.includes('background')

/**
 * How a call runs: the only mode its tool allows, or the model's choice when it allows both. In
 * the open mode the modes are those of the tool `call_tool` reaches, and the model may set the
 * background argument on `call_tool` or inside the input it passes.
 */
export function callMode(
  modes: readonly CallMode[] | undefined,
  inputs: readonly unknown[],
): CallMode {
  if (!modes || modes.length === 0) return 'awaited'
  if (!allowsBoth(modes)) return modes[0] as CallMode
  const chosen = inputs.some((input) => asRecord(input)?.[BACKGROUND_ARGUMENT] === true)
  return chosen ? 'background' : 'awaited'
}

/** The input a tool receives: the background argument is the harness's, not the tool's. */
export function withoutBackground(input: unknown, modes: readonly CallMode[]): unknown {
  const record = asRecord(input)
  if (!record || !allowsBoth(modes) || !(BACKGROUND_ARGUMENT in record)) return input
  const { [BACKGROUND_ARGUMENT]: _, ...rest } = record
  return rest
}

/** Tools whose name or description holds the most words of the query, best first. */
export function searchTools(specs: readonly ToolSpec[], query: string): ToolSpec[] {
  const words = query.toLowerCase().split(/\W+/u).filter(Boolean)
  return specs
    .map((spec) => {
      const haystack = `${spec.name} ${spec.description}`.toLowerCase()
      return { spec, score: words.filter((w) => haystack.includes(w)).length }
    })
    .filter((s) => s.score > 0)
    .toSorted((a, b) => b.score - a.score || (a.spec.name < b.spec.name ? -1 : 1))
    .map((s) => s.spec)
}

/**
 * What `search_tools` returns: each tool's own input schema and modes. The background choice goes
 * on `call_tool`, so it is not added to the schemas listed here. `readSearchResult` reads it back.
 */
export function searchResult(specs: readonly ToolSpec[], query: unknown): string {
  const found = searchTools(specs, typeof query === 'string' ? query : '')
  if (found.length === 0) return 'No tool matches.'
  return JSON.stringify(
    found.map((spec): PresentedTool => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      modes: spec.modes,
    })),
  )
}

/**
 * The tools the text of a `search_tools` result describes; none for any other text. A model
 * adapter that loads tools natively learns them from here.
 */
export function readSearchResult(text: string): PresentedTool[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((t: unknown) => {
    const tool = asRecord(t)
    if (!tool || typeof tool['name'] !== 'string') return []
    const modes = Array.isArray(tool['modes'])
      ? tool['modes'].filter((m): m is CallMode => m === 'awaited' || m === 'background')
      : []
    return [
      {
        name: tool['name'],
        description: typeof tool['description'] === 'string' ? tool['description'] : '',
        inputSchema: asRecord(tool['inputSchema']) ?? {},
        modes,
      },
    ]
  })
}

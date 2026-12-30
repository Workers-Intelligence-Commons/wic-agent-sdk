import type {
  CallMode,
  FreeText,
  JSONSchema,
  PresentedTool,
  ToolMode,
  ToolSpec,
} from './journal.ts'

import { LIST_FUNCTIONS, RUN_SCRIPT } from './state.ts'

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

export const LIST_FUNCTIONS_TOOL: ToolSpec = {
  name: LIST_FUNCTIONS,
  description: `List the functions you can call from ${RUN_SCRIPT}. Without arguments, you get all of them in short form. Before you call a function, get its input schema by giving its name in names.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Words to look for in the names and descriptions.' },
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'Names of the functions to describe in full.',
      },
    },
  },
  modes: ['awaited'],
}

export const RUN_SCRIPT_TOOL: ToolSpec = {
  name: RUN_SCRIPT,
  description: [
    `Run a JavaScript script that calls your functions. Find them with ${LIST_FUNCTIONS}.`,
    'The script is the body of an async function. Call a function with await functions.name(input), where input is one object, or await functions["name"](input) when the name is not a plain identifier. Use Promise.all to make several calls at once.',
    'A function returns its result as text: when that text is JSON, read it with JSON.parse. When a call fails or is refused, it throws an error that says why.',
    'End with return value. You see only that value, so return what you need and nothing more.',
    'The script has the JavaScript language and your functions, and nothing else: no imports, network, files, timers or console.',
    'A script waits for every call it makes, also for one that takes hours. Run such a script in the background to go on meanwhile.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: { script: { type: 'string', description: 'The JavaScript to run.' } },
    required: ['script'],
  },
  modes: ['awaited', 'background'],
}

const SAY_FUNCTION =
  'Your other text is private: call functions.say({ text }) to say something to the person.'

/** The two tools of the script mode. In the private mode, `say` is one of the functions. */
const scriptTools = (freeText: FreeText): ToolSpec[] => [
  LIST_FUNCTIONS_TOOL,
  freeText === 'private'
    ? { ...RUN_SCRIPT_TOOL, description: `${RUN_SCRIPT_TOOL.description}\n${SAY_FUNCTION}` }
    : RUN_SCRIPT_TOOL,
]

/** The functions a script can call: the application's tools and, in the private mode, `say`. */
export const scriptFunctions = (
  specs: readonly ToolSpec[],
  freeText: FreeText,
): readonly ToolSpec[] =>
  freeText === 'private' ? [SAY_TOOL, ...specs.filter((s) => s.name !== SAY_TOOL.name)] : specs

/** Characters of a description kept in the short form of the list. */
const SHORT_DESCRIPTION = 100

function shortForm(spec: ToolSpec): string {
  const line = spec.description.trim().split('\n', 1)[0] ?? ''
  const sentence = /^.*?[.!?](?=\s|$)/u.exec(line)?.[0] ?? line
  const chars = Array.from(sentence)
  const short =
    chars.length > SHORT_DESCRIPTION ? `${chars.slice(0, SHORT_DESCRIPTION).join('')}…` : sentence
  return short === '' ? spec.name : `${spec.name}: ${short}`
}

const fullForm = (spec: ToolSpec): string =>
  `${spec.name}: ${spec.description}\nInput: ${JSON.stringify(spec.inputSchema)}`

/**
 * What `list_functions` returns, within `room` characters when it can: the functions given by name
 * in full, or those that match the query, or all of them, in short form, then by name alone when
 * the short form is too long.
 */
export function functionList(specs: readonly ToolSpec[], input: unknown, room: number): string {
  const { query, names } = asRecord(input) ?? {}
  if (Array.isArray(names) && names.length > 0) {
    const asked = [...new Set(names.filter((n) => typeof n === 'string'))]
    return asked
      .map((name) => {
        const spec = specs.find((s) => s.name === name)
        return spec ? fullForm(spec) : `There is no function named ${name}.`
      })
      .join('\n\n')
  }
  const searched = typeof query === 'string' && query.trim() !== ''
  const found = searched
    ? searchTools(specs, query)
    : specs.toSorted((a, b) => (a.name < b.name ? -1 : 1))
  if (found.length === 0) return searched ? 'No function matches.' : 'There is no function.'
  const count = searched
    ? `${found.length} of ${specs.length} functions`
    : `${found.length} functions`
  const list = [`${count}:`, ...found.map(shortForm)].join('\n')
  if (list.length <= room) return list
  return `${count}, by name only because the list is long. Give words in query to narrow it.\n${found
    .map((s) => s.name)
    .join('\n')}`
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
 * tools are reached through search and call, and in the script mode through a script, so the list
 * stays the same as tools are added.
 */
export function presentedTools(
  freeText: FreeText,
  toolMode: ToolMode,
  tools: readonly ToolSpec[],
): PresentedTool[] {
  if (toolMode === 'script') return scriptTools(freeText).map(presentTool)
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

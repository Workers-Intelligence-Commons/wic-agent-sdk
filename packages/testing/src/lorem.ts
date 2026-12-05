// Fake models for trying an application without a real model or model server: lorem ipsum written
// in advance, streamed word by word. This entry point imports only the harness, so an application
// can embed it without the rest of this package.

import {
  type AssistantPart,
  CALL_TOOL,
  type JSONSchema,
  type ModelPort,
  type ModelRequest,
  modelFromPromise,
  type PresentedTool,
} from '@workers-intelligence-commons/harness'

/**
 * `lorem` answers with text. `lorem-tools` calls one tool of the request at each turn, in turn,
 * then answers with text once the call's result is in.
 */
export const LOREM_MODELS = ['lorem', 'lorem-tools'] as const
export type LoremModel = (typeof LOREM_MODELS)[number]

export const isLoremModel = (id: string): id is LoremModel =>
  (LOREM_MODELS as readonly string[]).includes(id)

const PARAGRAPHS = [
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.',
  'Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.',
  'Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur.',
  'Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.',
]

const SENTENCE = 'Lorem ipsum dolor sit amet.'

/**
 * Tools `lorem-tools` never calls: a question would wait for the person, and `call_tool` needs the
 * name of a tool that lorem cannot know.
 */
const SKIPPED = new Set(['ask_user', CALL_TOOL.name])

export type LoremOptions = {
  /** Pause before each word, so the stream looks like a model's. Default 30. */
  delayMs?: number
  contextSize?: number
}

export function loremModel(kind: LoremModel, options: LoremOptions = {}): ModelPort {
  const delayMs = options.delayMs ?? 30
  return modelFromPromise({
    contextSize: options.contextSize ?? 100_000,
    reasoningLevels: ['off'],
    async *stream(request, signal) {
      const parts = respond(kind, request)
      for (const part of parts) {
        if (part.type !== 'text') continue
        for (const word of part.text.split(/(?<=\s)/u)) {
          await sleep(delayMs, signal)
          yield { type: 'text_delta', text: word }
        }
      }
      signal.throwIfAborted()
      for (const part of parts) yield { type: 'part', part }
      // No provider counted anything.
      yield { type: 'usage', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
    },
  })
}

function respond(kind: LoremModel, request: ModelRequest): AssistantPart[] {
  const view = request.view
  const replies = view.filter((e) => e.kind === 'text').length
  const text = [0, 1].map((n) => PARAGRAPHS[(replies + n) % PARAGRAPHS.length]).join('\n\n')
  const last = view.at(-1)
  if (kind === 'lorem' || last?.kind === 'tool_result' || last?.kind === 'tool_outcome') {
    return [{ type: 'text', text }]
  }
  const tools = request.tools.filter((t) => !SKIPPED.has(t.name))
  const calls = view.filter((e) => e.kind === 'tool_call').length
  const tool = tools[calls % Math.max(1, tools.length)]
  // The call identifier comes from the item that triggered the response, so it stays unique in
  // the conversation without a counter that compaction would reset.
  const trigger = view.findLast((e) => 'id' in e)
  if (!tool || !trigger || !('id' in trigger)) return [{ type: 'text', text }]
  return [
    { type: 'text', text: `${SENTENCE} Calling ${tool.name}.` },
    { type: 'tool_call', callId: `lorem-${trigger.id}`, tool: tool.name, input: input(tool) },
  ]
}

/** An input that fills the required fields of the tool's schema with lorem. */
function input(tool: PresentedTool): Record<string, unknown> {
  const schema = tool.inputSchema as {
    properties?: Record<string, JSONSchema>
    required?: string[]
  }
  return Object.fromEntries(
    (schema.required ?? []).map((name) => [name, sample(schema.properties?.[name] ?? {})]),
  )
}

function sample(schema: JSONSchema): unknown {
  const s = schema as { type?: string; enum?: unknown[] }
  if (s.enum?.length) return s.enum[0]
  if (s.type === 'number' || s.type === 'integer') return 1
  if (s.type === 'boolean') return false
  if (s.type === 'array') return []
  if (s.type === 'object') return {}
  return SENTENCE
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    if (ms <= 0) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

// Conversion between the harness's requests and responses and pi-ai's messages, including the
// translation of `search_tools` and `call_tool` into a provider's native on-demand tool loading.

import type {
  Api,
  AssistantMessage,
  Context,
  ImageContent,
  JsonObject,
  Message,
  Model,
  SystemMessage,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  TSchema,
} from '@earendil-works/pi-ai'
import {
  type AssistantPart,
  BACKGROUND_ARGUMENT,
  CALL_TOOL,
  type ModelRequest,
  type Part,
  type PresentedTool,
  SEARCH_TOOL,
} from '@workers-intelligence-commons/harness'
import { type TranscriptEntry, toTranscript } from '@workers-intelligence-commons/harness/codecs'

/** The fields of a pi-ai model this module reads. */
export type Target = Pick<Model<Api>, 'api' | 'provider' | 'id'> & {
  compat?: Model<Api>['compat']
}

/**
 * Opaque data of a response: a thinking block, or what pi-ai attaches to its non-empty texts and to
 * its calls, and the calls the model made directly to a tool it had loaded natively. Texts and
 * calls are counted by their position in the response, not by identifier, because the harness may
 * give a call a new identifier. It is valid only for the model that produced it.
 */
export type PiOpaque =
  | { thinking: ThinkingContent }
  | { texts: (string | null)[]; toolCalls: (ToolCallExtra | null)[]; direct?: number[] }

type ToolCallExtra = Omit<ToolCall, 'type' | 'id' | 'name' | 'arguments' | 'argumentsError'>

/** Provider written into the opaque data: the exact API, provider and model. */
export const opaqueProvider = (model: Target) => `pi:${model.api}:${model.provider}:${model.id}`

/**
 * Whether pi-ai sends tools added during a conversation through the provider's own mechanism,
 * without rewriting the start of the request. Without it, pi-ai would fold added tools into the
 * first message and break the prompt cache, so the adapter keeps `search_tools` and `call_tool`
 * as ordinary tools. The conditions mirror the ones each pi-ai 1.4 API module checks.
 */
export function nativeToolLoading(model: Target): boolean {
  const compat = (model.compat ?? {}) as Record<string, unknown>
  if (compat.supportsMidConvoSystemMessages !== true) return false
  switch (model.api) {
    case 'anthropic-messages':
      return compat.supportsMidConvoToolChanges === true
    case 'openai-responses':
    case 'azure-openai-responses':
      return compat.supportsAdditionalTools === true || compat.supportsToolSearch === true
    case 'openai-completions':
      return compat.supportsMidConvoToolAdditions === true
    default:
      return false
  }
}

const DATA_URI = /^data:([^;,]+);base64,(.*)$/s

/** An image in `data:` leaves as an image; another file, which pi-ai cannot read, as a mention. */
function content(parts: readonly Part[]): (TextContent | ImageContent)[] {
  return parts.map((p) => {
    if (p.type === 'text') return { type: 'text', text: p.text }
    const data = DATA_URI.exec(p.uri)
    if (data && p.mediaType.startsWith('image/')) {
      return { type: 'image', data: data[2] ?? '', mimeType: data[1] ?? p.mediaType }
    }
    return { type: 'text', text: `[File ${p.mediaType}: ${p.uri}]` }
  })
}

const piTool = (tool: Pick<PresentedTool, 'name' | 'description' | 'inputSchema'>): Tool => ({
  name: tool.name,
  description: tool.description,
  // pi-ai sends a TypeBox schema as the plain JSON Schema it is.
  parameters: (typeof tool.inputSchema === 'object' ? tool.inputSchema : {}) as TSchema,
})

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The tools a `search_tools` result describes. The harness writes them as a JSON list of presented
 * tools; any other text, such as "No tool matches.", describes none.
 */
function foundTools(output: readonly Part[]): Tool[] {
  const text = output.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((t: unknown) =>
    isObject(t) && typeof t.name === 'string'
      ? [
          piTool({
            name: t.name,
            description: typeof t.description === 'string' ? t.description : '',
            inputSchema: isObject(t.inputSchema) ? t.inputSchema : {},
          }),
        ]
      : [],
  )
}

/** A direct call to a loaded tool, as the `call_tool` call the harness understands. */
function toCallTool(name: string, args: JsonObject): Record<string, unknown> {
  const { [BACKGROUND_ARGUMENT]: background, ...input } = args
  return { name, input, ...(background !== undefined ? { [BACKGROUND_ARGUMENT]: background } : {}) }
}

/** The direct call a `call_tool` call came from. */
function fromCallTool(input: unknown): { name: string; args: JsonObject } | undefined {
  if (!isObject(input) || typeof input.name !== 'string') return undefined
  const args = isObject(input.input) ? (input.input as JsonObject) : {}
  const background = input[BACKGROUND_ARGUMENT]
  return {
    name: input.name,
    args:
      background !== undefined
        ? { ...args, [BACKGROUND_ARGUMENT]: background as JsonObject[string] }
        : args,
  }
}

const ZERO_USAGE: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

type AssistantEntry = Extract<
  TranscriptEntry,
  { type: 'assistant_text' | 'reasoning' | 'tool_call' }
>

/**
 * One response as a pi-ai message, with only the opaque data of this model. `names` receives the
 * name each call is sent under, which its result must repeat.
 */
function assistantMessage(
  entries: AssistantEntry[],
  model: Target,
  names: Map<string, string>,
): AssistantMessage {
  const own = opaqueProvider(model)
  const blocks: AssistantMessage['content'] = []
  let signatures: Extract<PiOpaque, { texts: unknown }> | undefined
  for (const entry of entries) {
    if (entry.type === 'assistant_text') blocks.push({ type: 'text', text: entry.text })
    else if (entry.type === 'tool_call') {
      blocks.push({
        type: 'toolCall',
        id: entry.callId,
        name: entry.tool,
        arguments: isObject(entry.input) ? (entry.input as JsonObject) : {},
      })
    } else if (entry.opaque?.provider === own) {
      const data = entry.opaque.data as PiOpaque
      if ('thinking' in data) blocks.push(data.thinking)
      else signatures = data
    }
  }
  const direct = new Set(signatures?.direct ?? [])
  let text = 0
  let calls = 0
  for (const block of blocks) {
    if (block.type === 'text') {
      const signature = signatures?.texts[text++]
      if (signature) block.textSignature = signature
    } else if (block.type === 'toolCall') {
      const position = calls++
      Object.assign(block, signatures?.toolCalls[position])
      const call = direct.has(position) ? fromCallTool(block.arguments) : undefined
      if (call) {
        block.name = call.name
        block.arguments = call.args
      }
      names.set(block.id, block.name)
    }
  }
  return {
    role: 'assistant',
    content: blocks,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason: blocks.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp: 0,
  }
}

const systemUpdate = (toolsAdded: Tool[]): SystemMessage => ({
  role: 'system',
  content: '',
  toolsAdded,
  timestamp: 0,
})

/**
 * The request as a pi-ai context. Entries the harness reads with the authority of instructions
 * leave as user messages: not every provider accepts a system message mid-conversation, and pi-ai
 * would otherwise fold them into the system prompt, far from their place.
 *
 * With `native`, the tools each `search_tools` result describes are added to the conversation right
 * after that run of results, through pi-ai's tool changes, which reach the provider as its own
 * on-demand loading. Every message depends only on the entries before it, so the request grows
 * only at its end.
 */
export function toPiContext(request: ModelRequest, model: Target, native: boolean): Context {
  const translate = native && request.toolSearch
  const messages: Message[] = []
  const names = new Map<string, string>()
  const searches = new Set<string>()
  const offered = new Set(request.tools.map((t) => t.name))
  const loaded = new Map<string, string>()
  let pending: AssistantEntry[] = []
  let additions: Tool[] = []
  const flushAssistant = () => {
    if (pending.length > 0) messages.push(assistantMessage(pending, model, names))
    pending = []
  }
  const flushAdditions = () => {
    if (additions.length > 0) messages.push(systemUpdate(additions))
    additions = []
  }
  for (const entry of toTranscript(request)) {
    if (entry.type !== 'tool_result') flushAdditions()
    switch (entry.type) {
      case 'assistant_text':
      case 'reasoning':
        pending.push(entry)
        break
      case 'tool_call':
        if (translate && entry.tool === SEARCH_TOOL.name) searches.add(entry.callId)
        pending.push(entry)
        break
      case 'user':
      case 'developer':
        flushAssistant()
        messages.push({ role: 'user', content: content(entry.parts), timestamp: 0 })
        break
      case 'tool_result':
        flushAssistant()
        messages.push({
          role: 'toolResult',
          toolCallId: entry.callId,
          toolName: names.get(entry.callId) ?? entry.tool,
          content: content(entry.output),
          isError: entry.isError,
          timestamp: 0,
        })
        if (searches.has(entry.callId) && !entry.isError) {
          for (const tool of foundTools(entry.output)) {
            const declaration = JSON.stringify(tool)
            if (offered.has(tool.name) || loaded.get(tool.name) === declaration) continue
            loaded.set(tool.name, declaration)
            additions.push(tool)
          }
        }
        break
    }
  }
  flushAssistant()
  flushAdditions()
  return {
    ...(request.instructions ? { systemPrompt: request.instructions } : {}),
    messages,
    ...(request.tools.length > 0 ? { tools: request.tools.map(piTool) } : {}),
  }
}

/**
 * A final pi-ai message as the parts of a response; what pi-ai attaches to texts and calls goes
 * into a reasoning part. With `native`, a call to a tool the harness did not present is a call to a
 * tool loaded on demand, and becomes the `call_tool` call it stands for.
 */
export function fromPiMessage(
  message: AssistantMessage,
  model: Target,
  request: Pick<ModelRequest, 'tools' | 'toolSearch'>,
  native: boolean,
): AssistantPart[] {
  const provider = opaqueProvider(model)
  const translate = native && request.toolSearch
  const offered = new Set(request.tools.map((t) => t.name))
  const parts: AssistantPart[] = []
  const texts: (string | null)[] = []
  const toolCalls: (ToolCallExtra | null)[] = []
  const direct: number[] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text })
      // The journal sends an empty text back as nothing, so it takes no place among the texts.
      if (block.text !== '') texts.push(block.textSignature ?? null)
    } else if (block.type === 'thinking') {
      parts.push({
        type: 'reasoning',
        ...(block.thinking !== '' && !block.redacted ? { text: block.thinking } : {}),
        opaque: { provider, data: { thinking: block } satisfies PiOpaque },
      })
    } else {
      const { type: _type, id, name, arguments: args, argumentsError, ...extra } = block
      toolCalls.push(Object.keys(extra).length > 0 ? extra : null)
      if (translate && !offered.has(name)) {
        direct.push(toolCalls.length - 1)
        // Arguments that are not a JSON object stay as text, and the tool validation then
        // returns an error result to the model.
        const input = argumentsError ?? toCallTool(name, args)
        parts.push({
          type: 'tool_call',
          callId: id,
          tool: CALL_TOOL.name,
          input: typeof input === 'string' ? { name, input } : input,
        })
      } else {
        parts.push({ type: 'tool_call', callId: id, tool: name, input: argumentsError ?? args })
      }
    }
  }
  if (texts.some((t) => t !== null) || toolCalls.some((c) => c !== null) || direct.length > 0) {
    parts.push({
      type: 'reasoning',
      opaque: {
        provider,
        data: {
          texts,
          toolCalls: toolCalls.some((c) => c !== null) ? toolCalls : [],
          ...(direct.length > 0 ? { direct } : {}),
        } satisfies PiOpaque,
      },
    })
  }
  return parts
}

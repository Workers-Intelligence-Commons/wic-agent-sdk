// What the editor is shown of a conversation: the items of its journal and the text as it streams,
// turned into `session/update` notifications.

import type * as acp from '@agentclientprotocol/sdk'
import {
  CALL_TOOL,
  type HarnessEvent,
  type Item,
  type ItemOf,
  type Part,
  SAY_TOOL,
  type ToolMode,
} from '@workers-intelligence-commons/harness'

import { READ_TEXT_FILE_TOOL, RUN_COMMAND_TOOL, WRITE_TEXT_FILE_TOOL } from './editor-tools.ts'

/** The tool a call reaches and the input it passes: through `call_tool`, the tool it names. */
export function reachedTool(
  call: { tool: string; input: unknown },
  toolMode: ToolMode,
): { tool: string; input: unknown } {
  if (toolMode !== 'open' || call.tool !== CALL_TOOL.name) return call
  const input = (call.input ?? {}) as { name?: unknown; input?: unknown }
  return { tool: typeof input.name === 'string' ? input.name : '', input: input.input ?? {} }
}

export function toolKind(tool: string): acp.ToolKind {
  if (tool === READ_TEXT_FILE_TOOL) return 'read'
  if (tool === WRITE_TEXT_FILE_TOOL) return 'edit'
  if (tool === RUN_COMMAND_TOOL) return 'execute'
  return 'other'
}

export function toolTitle(tool: string, input: unknown): string {
  const shown = JSON.stringify(input ?? {})
  return `${tool} ${shown.length > 80 ? `${shown.slice(0, 77)}...` : shown}`
}

export const textOf = (parts: readonly Part[]) =>
  parts.map((p) => (p.type === 'text' ? p.text : `[file ${p.uri}]`)).join('\n')

const chunk = (
  sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk',
  text: string,
): acp.SessionUpdate => ({ sessionUpdate, content: { type: 'text', text } })

const resultContent = (output: readonly Part[]): acp.ToolCallContent[] =>
  output.length === 0 ? [] : [{ type: 'content', content: { type: 'text', text: textOf(output) } }]

/** The editor's content blocks as parts of a message. Images and audio are not accepted. */
export function toParts(blocks: readonly acp.ContentBlock[]): Part[] {
  return blocks.flatMap((block): Part[] => {
    switch (block.type) {
      case 'text':
        return [{ type: 'text', text: block.text }]
      case 'resource_link':
        return [{ type: 'text', text: `Resource: ${block.name} (${block.uri})` }]
      case 'resource': {
        const resource = block.resource as { uri: string; text?: string }
        return resource.text === undefined
          ? [{ type: 'text', text: `Resource: ${resource.uri}` }]
          : [{ type: 'text', text: `Content of ${resource.uri}:\n${resource.text}` }]
      }
      default:
        return []
    }
  })
}

/**
 * Turns what one session's conversation writes and streams into updates. It remembers only what
 * shapes the display: whether free text is private, the tool mode, which calls are `say`, and
 * whether the current response already streamed its text.
 */
export function presenter() {
  let privateText = false
  let toolMode: ToolMode = 'fixed'
  const sayCalls = new Set<string>()
  let streamedText = false
  let streamedReasoning = false
  const freeText = () => (privateText ? 'agent_thought_chunk' : 'agent_message_chunk')

  function item(entry: Item, replaying: boolean): acp.SessionUpdate[] {
    const response =
      entry.kind === 'text' || entry.kind === 'reasoning' || entry.kind === 'tool_call'
    // A response's items are written together after it streamed; the next item ends it.
    const streamed = { text: streamedText, reasoning: streamedReasoning }
    if (!response) streamedText = streamedReasoning = false
    switch (entry.kind) {
      case 'opened':
        privateText = entry.freeText === 'private'
        toolMode = entry.toolMode
        return []
      case 'message':
        if (!replaying) return []
        return entry.parts.map((p) =>
          chunk('user_message_chunk', p.type === 'text' ? p.text : `[file ${p.uri}]`),
        )
      case 'text':
        return streamed.text || entry.text === '' ? [] : [chunk(freeText(), entry.text)]
      case 'reasoning':
        return streamed.reasoning || !entry.text ? [] : [chunk('agent_thought_chunk', entry.text)]
      case 'tool_call':
        return toolCall(entry)
      case 'permission':
        if (sayCalls.has(entry.callId) || entry.answer === 'pending') return []
        return [
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: entry.callId,
            status: entry.answer === 'allow' ? 'in_progress' : 'failed',
          },
        ]
      case 'tool_running':
        if (sayCalls.has(entry.callId)) return []
        return [
          { sessionUpdate: 'tool_call_update', toolCallId: entry.callId, status: 'in_progress' },
        ]
      case 'tool_result':
      case 'tool_outcome':
        return result(entry)
      case 'model_failed':
        return [chunk('agent_message_chunk', `The model failed: ${entry.error}`)]
      default:
        return []
    }
  }

  function toolCall(entry: ItemOf<'tool_call'>): acp.SessionUpdate[] {
    const reached = reachedTool(entry, toolMode)
    if (privateText && entry.tool === SAY_TOOL.name) {
      sayCalls.add(entry.callId)
      const text = (entry.input as { text?: unknown } | null)?.text
      return typeof text === 'string' ? [chunk('agent_message_chunk', text)] : []
    }
    return [
      {
        sessionUpdate: 'tool_call',
        toolCallId: entry.callId,
        title: toolTitle(reached.tool, reached.input),
        kind: toolKind(reached.tool),
        status: 'pending',
        rawInput: reached.input,
      },
    ]
  }

  function result(entry: ItemOf<'tool_result'> | ItemOf<'tool_outcome'>): acp.SessionUpdate[] {
    if (sayCalls.has(entry.callId)) return []
    const receipt = entry.kind === 'tool_result' && entry.receipt === true
    return [
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: entry.callId,
        status: receipt ? 'in_progress' : entry.isError ? 'failed' : 'completed',
        content: resultContent(entry.output),
        ...(receipt ? {} : { rawOutput: entry.output }),
      },
    ]
  }

  return {
    item,
    /** The updates for one event of `send`. */
    event(event: HarnessEvent): acp.SessionUpdate[] {
      switch (event.type) {
        case 'item':
          return item(event.item, false)
        case 'text_delta':
          streamedText = true
          return [chunk(freeText(), event.text)]
        case 'reasoning_delta':
          streamedReasoning = true
          return [chunk('agent_thought_chunk', event.text)]
        default:
          return []
      }
    },
    get toolMode() {
      return toolMode
    },
  }
}

export type Presenter = ReturnType<typeof presenter>

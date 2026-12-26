// Plays the role of `send` around the decision logic, with a scripted model, permissions port and
// tools, and checks after every call the rules that hold for any conversation.

import { expect } from 'bun:test'

import {
  accept,
  type AssistantPart,
  type Conversation,
  type FinalState,
  type Input,
  type InputBody,
  type InputFailure,
  type Limits,
  next,
  record,
} from '../src/decide.ts'
import type { Item, Part, PermissionAnswer } from '../src/journal.ts'
import { type CallState, extend, replay } from '../src/state.ts'
import type { ViewEntry } from '../src/view.ts'
import { journalViolations } from '../src/violations.ts'
import type { ToolSpec } from '../src/tools.ts'

export type Request = { view: ViewEntry[]; tools: unknown; reasoning?: string }

export type World = {
  /** Answers each model call; `{ error }` makes the call fail. */
  model: (request: Request, n: number) => AssistantPart[] | { error: string }
  permission?: (call: CallState) => PermissionAnswer
  /**
   * Runs a tool; `later` means its outcome arrives as an input, and `limitMs` is how long a
   * background call may run, as its tool declares.
   */
  tool?: (call: CallState) => { output: Part[]; isError?: boolean } | 'later' | { limitMs: number }
}

export const say = (t: string): AssistantPart[] => [{ type: 'text', text: t }]
export const callTool = (callId: string, tool: string, input: unknown = {}): AssistantPart[] => [
  { type: 'tool_call', callId, tool, input },
]
export const textOf = (output: Part[]) =>
  output.map((p) => (p.type === 'text' ? p.text : '')).join('')

export const echo: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  modes: ['awaited'],
}
export const job: ToolSpec = {
  name: 'job',
  description: 'A long job.',
  inputSchema: { type: 'object', properties: {} },
  modes: ['background'],
}
export const either: ToolSpec = {
  name: 'either',
  description: 'Runs either way.',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  modes: ['awaited', 'background'],
}

export function conversation(
  world: World,
  options: Partial<Conversation> & { limits?: Limits; room?: number } = {},
) {
  const settings: Conversation = {
    conversationId: 'c1',
    freeText: 'direct',
    toolMode: 'fixed',
    instructions: '',
    tools: [echo, job, either],
    ...options,
  }
  const limits = options.limits ?? {}
  let journal: Item[] = []
  const requests: Request[] = []
  const runs: string[] = []
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  let modelCalls = 0
  let compactedSince = 0

  function send(
    body: InputBody,
    at = new Date((clock += 1000)).toISOString(),
  ): { final?: FinalState; failure?: InputFailure; written: Item[] } {
    const input = { ...body, at } as Input
    let state = replay(journal)
    const accepted = accept(state, input, settings, limits)
    if ('failure' in accepted) return { failure: accepted.failure, written: [] }
    const written: Item[] = [...accepted.items]
    state = extend(state, accepted.items)
    for (let guard = 0; guard < 200; guard++) {
      const step = next(state, at, limits, options.room)
      let items: Item[]
      if (step.type === 'finish') {
        journal = state.items
        // The state carried step by step through the turn is the one the journal alone gives.
        expect(state).toEqual(replay(journal))
        checkRules()
        return { final: step.final, written }
      } else if (step.type === 'write') items = step.items
      else if (step.type === 'check_permission') {
        const answer = world.permission?.(step.call) ?? { answer: 'allow', decidedBy: 'test' }
        items = record(state, { type: 'permission', callId: step.call.callId, answer, at }, limits)
      } else if (step.type === 'run_tool') {
        runs.push(step.call.callId)
        const out = world.tool?.(step.call) ?? { output: [{ type: 'text', text: 'ok' }] }
        items = record(
          state,
          out === 'later'
            ? { type: 'tool_running', callId: step.call.callId, at }
            : 'limitMs' in out
              ? { type: 'tool_running', callId: step.call.callId, limitMs: out.limitMs, at }
              : { type: 'tool_done', callId: step.call.callId, ...out, at },
          limits,
        )
      } else if (step.type === 'summarize') {
        compactedSince = requests.length
        const summary = `summary of ${step.view.length} entries`
        items = record(state, { type: 'summary', from: step.from, to: step.to, summary, at })
      } else if (step.type === 'run_script') {
        throw new Error('this driver runs no script: scripts are tested through `send`')
      } else {
        const request: Request = {
          view: step.view,
          tools: step.tools,
          ...(step.reasoning ? { reasoning: step.reasoning } : {}),
        }
        requests.push(request)
        const answer = world.model(request, modelCalls++)
        items = record(
          state,
          Array.isArray(answer)
            ? { type: 'model_response', parts: answer, at }
            : { type: 'model_failed', error: answer.error, at },
        )
      }
      expect(items.length).toBeGreaterThan(0)
      written.push(...items)
      state = extend(state, items)
    }
    throw new Error('the decision loop did not finish')
  }

  /** Rules every journal and every sequence of requests must keep. */
  function checkRules() {
    expect(journalViolations(journal)).toEqual([])
    // Outside compaction, a request starts with the previous one: the provider's cache holds.
    for (let n = Math.max(1, compactedSince + 1); n < requests.length; n++) {
      const before = (requests[n - 1] as Request).view
      const after = (requests[n] as Request).view
      expect(after.slice(0, before.length)).toEqual(before)
      expect((requests[n] as Request).tools).toEqual((requests[n - 1] as Request).tools)
    }
  }

  return {
    send,
    requests,
    runs,
    get journal() {
      return journal
    },
    set journal(items: Item[]) {
      journal = items
    },
    get state() {
      return replay(journal)
    },
    now: () => new Date(clock).toISOString(),
  }
}

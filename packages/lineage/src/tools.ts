// The lineage tools, served as a tools port the application combines with its own.

import { Effect } from 'effect'

import {
  AdapterCrashed,
  type Part,
  ToolFailed,
  type ToolFailure,
  type ToolRequest,
  type ToolRun,
  type ToolSpec,
  type ToolsPort,
} from '@workers-intelligence-commons/harness'

import type { LineageFailure } from './port.ts'
import {
  ANSWER,
  ASK,
  CREATE_CHILD,
  isLineageTool,
  type LineageCall,
  parseCall,
  rootOf,
  SEND_MESSAGE,
  STOP_CONVERSATION,
} from './rules.ts'
import { childIdOf, type LineageOptions, placeOf, resolve, subtree } from './tree.ts'

/** Set on every lineage tool, so that permission rules and applications can tell them apart. */
export const LINEAGE_META = { source: 'lineage' } as const

const conversationField = {
  type: 'string',
  description:
    'The conversation: its identifier, or for one of your children the name you gave it.',
}

export const LINEAGE_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: CREATE_CHILD,
    description:
      'Create a child conversation and give it a task. Its result comes back as the outcome of this call. Afterwards you can reach the child by the name you gave it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A short name for the child, unique among yours.' },
        task: { type: 'string', description: 'What the child should do.' },
      },
      required: ['name', 'task'],
    },
    modes: ['awaited', 'background'],
    meta: LINEAGE_META,
  },
  {
    name: STOP_CONVERSATION,
    description:
      'Stop one of your children or their descendants. Everything below it stops with it.',
    inputSchema: {
      type: 'object',
      properties: { conversation: conversationField },
      required: ['conversation'],
    },
    modes: ['awaited'],
    annotations: { destructiveHint: true },
    meta: LINEAGE_META,
  },
  {
    name: SEND_MESSAGE,
    description:
      'Send a message to another conversation of your tree, without waiting for a reply.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: conversationField,
        text: { type: 'string', description: 'The message.' },
      },
      required: ['conversation', 'text'],
    },
    modes: ['awaited'],
    meta: LINEAGE_META,
  },
  {
    name: ASK,
    description:
      'Ask another conversation of your tree a question. Its answer comes back as the outcome of this call.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: conversationField,
        question: { type: 'string', description: 'The question.' },
      },
      required: ['conversation', 'question'],
    },
    modes: ['awaited', 'background'],
    meta: LINEAGE_META,
  },
  {
    name: ANSWER,
    description:
      'Answer a question or report the result of a task that another conversation gave you, with the conversation and question it named.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: {
          type: 'string',
          description: 'The conversation that asked.',
        },
        question: { type: 'string', description: 'The question identifier it gave you.' },
        text: { type: 'string', description: 'Your answer or result.' },
      },
      required: ['conversation', 'question', 'text'],
    },
    modes: ['awaited'],
    meta: LINEAGE_META,
  },
]

const text = (t: string): Part[] => [{ type: 'text', text: t }]
const done = (t: string): ToolRun => ({ type: 'done', output: text(t) })
const refused = (t: string): ToolRun => ({ type: 'done', output: text(t), isError: true })

const toToolFailure = (failure: LineageFailure): ToolFailure =>
  failure._tag === 'LineageFailed'
    ? new ToolFailed({ message: failure.message })
    : new AdapterCrashed({ port: 'tools', cause: failure.cause })

const howToAnswer = (asker: string, callId: string) =>
  `Reply with the ${ANSWER} tool, giving conversation "${asker}" and question "${callId}".`

function runCall(
  options: LineageOptions,
  request: ToolRequest,
  call: LineageCall,
): Effect.Effect<ToolRun, LineageFailure> {
  const { port } = options
  const trust = options.trust ?? 'known'
  const caller = request.conversationId
  const { at } = request
  const tell = (target: string, body: string) =>
    port.deliver(target, { type: 'agent_message', agent: caller, trust, parts: text(body), at })
  const spend = Effect.flatMap(placeOf(port, caller), (place) => port.spend(rootOf(place)))
  const SPENT = 'The budget for messages between agents in this tree is spent.'

  return Effect.gen(function* () {
    switch (call.tool) {
      case CREATE_CHILD: {
        const id = childIdOf(options, caller, call.name)
        if ((yield* port.childrenOf(caller)).includes(id)) {
          return refused(`You already have a child named ${call.name}.`)
        }
        if (!(yield* spend)) return refused(SPENT)
        yield* port.create({ id, parent: caller, name: call.name, at })
        yield* tell(
          id,
          `Task from conversation "${caller}", which created you:\n\n${call.task}\n\nWhen you are done, report your result. ${howToAnswer(caller, request.callId)}`,
        )
        return { type: 'running' } satisfies ToolRun
      }
      case STOP_CONVERSATION: {
        const target = yield* resolve(options, caller, call.conversation)
        const reached = yield* subtree(port, target)
        for (const id of reached) yield* port.stop(id, at)
        const below = reached.length - 1
        return done(
          below === 0
            ? `Stopped ${target}.`
            : `Stopped ${target} and ${below} conversation${below === 1 ? '' : 's'} below it.`,
        )
      }
      case SEND_MESSAGE: {
        const target = yield* resolve(options, caller, call.conversation)
        if (!(yield* spend)) return refused(SPENT)
        yield* tell(target, call.text)
        return done(`Delivered to ${target}.`)
      }
      case ASK: {
        const target = yield* resolve(options, caller, call.conversation)
        if (!(yield* spend)) return refused(SPENT)
        yield* tell(
          target,
          `Question from conversation "${caller}":\n\n${call.question}\n\n${howToAnswer(caller, request.callId)}`,
        )
        return { type: 'running' } satisfies ToolRun
      }
      case ANSWER: {
        const target = yield* resolve(options, caller, call.conversation)
        yield* port.deliver(target, {
          type: 'tool_outcome',
          callId: call.question,
          output: text(`From conversation "${caller}":\n\n${call.text}`),
          at,
        })
        return done(`Delivered to ${target}.`)
      }
    }
  })
}

/**
 * The lineage tools as a tools port. Combine it with the application's tools, for example with
 * `combineTools` of the harness, for the conversations that may delegate. `create_child` and `ask`
 * return `running`: their outcome arrives when the other conversation calls `answer`.
 */
export function lineageTools(options: LineageOptions): ToolsPort {
  return {
    list: () => Effect.succeed(LINEAGE_TOOL_SPECS),
    run: (request) => {
      if (!isLineageTool(request.tool)) {
        return Effect.fail(new ToolFailed({ message: `No lineage tool named ${request.tool}.` }))
      }
      const call = parseCall(request.tool, request.input)
      if ('error' in call) return Effect.succeed(refused(call.error))
      return runCall(options, request, call).pipe(Effect.mapError(toToolFailure))
    },
  }
}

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

import { LineageFailed, type LineageFailure } from './port.ts'
import {
  ANSWER,
  ASK,
  BUDGET_SPENT,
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
    'The conversation: its identifier, or for one of your children the identifier of the create_child call that created it.',
}

export const LINEAGE_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: CREATE_CHILD,
    description:
      'Create a child conversation and give it a task. Its result comes back as the outcome of this call. You reach the child by the identifier of this call, even while it runs in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A short name for the child, for people to read.' },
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

const STOPPED = (id: string) => `Conversation "${id}" was stopped before it answered.`

const leftover = (name: string, id: string, created: boolean, reason: string) =>
  created
    ? `The child ${name} (${id}) exists but did not get its task: ${reason} Stop it with ${STOP_CONVERSATION}, or create another child.`
    : `The child ${name} could not be created: ${reason}`

function runCall(
  options: LineageOptions,
  request: ToolRequest,
  call: LineageCall,
): Effect.Effect<ToolRun, LineageFailure> {
  const { port } = options
  const trust = options.trust ?? 'known'
  const caller = request.conversationId
  const { at, callId, mode } = request
  // The key makes the target write a message once, even when this call runs again.
  const tell = (target: string, body: string) =>
    port.deliver(target, {
      type: 'agent_message',
      agent: caller,
      trust,
      parts: text(body),
      at,
      key: `lineage/${caller}/${callId}`,
    })
  const spend = Effect.flatMap(placeOf(port, caller), (place) => port.spend(rootOf(place)))
  /**
   * Opens the question that a question or a task waits on, then spends the budget for it, unless an
   * earlier run under this call identifier opened it. The question comes first, so that a run cut
   * between the two never spends twice; it may then not spend at all. `refusal` is what the call
   * returns instead, with nothing left open.
   */
  const openThenSpend = (addressee: string) =>
    Effect.gen(function* () {
      if (yield* alreadyAsked) return undefined
      yield* port.openQuestion({ asker: caller, callId, addressee, mode })
      if (yield* spend) return undefined
      yield* port.closeQuestion(caller, callId)
      return refused(BUDGET_SPENT)
    })
  const RUNNING: ToolRun = { type: 'running' }
  // A call that ran once returns what it returned then: the harness runs a call again when it could
  // not record its outcome.
  const once = (work: Effect.Effect<ToolRun, LineageFailure>) =>
    Effect.gen(function* () {
      const earlier = yield* port.resultOf(caller, callId)
      if (earlier) return earlier
      const result = yield* work
      yield* port.keepResult(caller, callId, result)
      return result
    })
  // Closes the question an answer settled, if the caller was its addressee.
  const closeAnswered = (asker: string, question: string) =>
    Effect.gen(function* () {
      const open = (yield* port.questionsOf(caller)).some(
        (q) => q.asker === asker && q.callId === question && q.addressee === caller,
      )
      if (open) yield* port.closeQuestion(asker, question)
    })
  // A question already opened under this call identifier means an earlier run started acting.
  const alreadyAsked = Effect.map(port.questionsOf(caller), (questions) =>
    questions.some((q) => q.asker === caller && q.callId === callId),
  )

  return Effect.gen(function* () {
    switch (call.tool) {
      case CREATE_CHILD:
        return yield* once(
          Effect.gen(function* () {
            const id = childIdOf(options, caller, callId)
            const exists = (yield* port.childrenOf(caller)).includes(id)
            // A child of this call whose task is no longer open was settled by an earlier run.
            if (exists && !(yield* alreadyAsked)) {
              return refused(`The task of ${id} is already settled.`)
            }
            const refusal = yield* openThenSpend(id)
            if (refusal) return refusal
            // An earlier run that stopped midway left its question open: this run does the steps
            // it did not finish. A step that fails closes the question, so that nothing waits.
            const giveUp = (created: boolean) => (failure: LineageFailure) =>
              Effect.andThen(
                Effect.ignore(port.closeQuestion(caller, callId)),
                Effect.fail(
                  failure._tag === 'LineageFailed'
                    ? new LineageFailed({
                        message: leftover(call.name, id, created, failure.message),
                      })
                    : failure,
                ),
              )
            if (!exists) {
              yield* port
                .create({ id, parent: caller, name: call.name, at })
                .pipe(Effect.catch(giveUp(false)))
            }
            yield* tell(
              id,
              `Task from conversation "${caller}", which created you:\n\n${call.task}\n\nWhen you are done, report your result. ${howToAnswer(caller, callId)}`,
            ).pipe(Effect.catch(giveUp(true)))
            return RUNNING
          }),
        )
      case STOP_CONVERSATION: {
        const target = yield* resolve(options, caller, call.conversation)
        const reached = yield* subtree(port, target)
        for (const id of reached) yield* port.stop(id, at)
        // Every question a stopped conversation was given fails at its asker, so that no call waits
        // for an answer that will not come; the questions it asked are dropped. Each failure is
        // delivered before its question closes, so that a run cut in between delivers it when it
        // runs again; the asker ignores an outcome its call already has.
        for (const id of reached) {
          for (const question of yield* port.questionsOf(id)) {
            if (question.addressee === id && !reached.includes(question.asker)) {
              yield* port.deliver(question.asker, {
                type: 'tool_outcome',
                callId: question.callId,
                output: text(STOPPED(id)),
                isError: true,
                at,
              })
            }
            yield* port.closeQuestion(question.asker, question.callId)
          }
        }
        const below = reached.length - 1
        return done(
          below === 0
            ? `Stopped ${target}.`
            : `Stopped ${target} and ${below} conversation${below === 1 ? '' : 's'} below it.`,
        )
      }
      case SEND_MESSAGE:
        return yield* once(
          Effect.gen(function* () {
            const target = yield* resolve(options, caller, call.conversation)
            if (!(yield* spend)) return refused(BUDGET_SPENT)
            yield* tell(target, call.text)
            return done(`Delivered to ${target}.`)
          }),
        )
      case ASK:
        return yield* once(
          Effect.gen(function* () {
            const target = yield* resolve(options, caller, call.conversation)
            const refusal = yield* openThenSpend(target)
            if (refusal) return refusal
            yield* tell(
              target,
              `Question from conversation "${caller}":\n\n${call.question}\n\n${howToAnswer(caller, callId)}`,
            )
            return RUNNING
          }),
        )
      case ANSWER: {
        const target = yield* resolve(options, caller, call.conversation)
        // The answer is delivered and kept before its question closes, so that a run cut at any
        // step finishes when it runs again: the asker ignores a second outcome for one call.
        const earlier = yield* port.resultOf(caller, callId)
        if (earlier) {
          if (earlier.type === 'done' && earlier.isError !== true) {
            yield* closeAnswered(target, call.question)
          }
          return earlier
        }
        const asked = (yield* port.questionsOf(caller)).some(
          (q) => q.asker === target && q.callId === call.question && q.addressee === caller,
        )
        if (!asked) {
          const result = refused(
            `Conversation "${target}" has no open question or task "${call.question}" for you.`,
          )
          yield* port.keepResult(caller, callId, result)
          return result
        }
        // The answer carries the trust given to agents, so that the turn it starts in the asker
        // is checked as one another agent triggered.
        yield* port.deliver(target, {
          type: 'tool_outcome',
          callId: call.question,
          output: text(`From conversation "${caller}":\n\n${call.text}`),
          trust,
          at,
        })
        const result = done(`Delivered to ${target}.`)
        yield* port.keepResult(caller, callId, result)
        yield* closeAnswered(target, call.question)
        return result
      }
    }
  })
}

/**
 * The lineage tools as a tools port. Combine it with the application's tools, for example with
 * `combineTools` of the harness, for the conversations that may delegate. `create_child` and `ask`
 * return `running`: their outcome arrives when the other conversation calls `answer`, or as an
 * error when that conversation is stopped first.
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

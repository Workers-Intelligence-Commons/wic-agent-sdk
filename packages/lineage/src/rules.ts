// Who may call a lineage tool on whom. Pure: the effectful side gathers the facts, these functions
// decide from them alone.

export const CREATE_CHILD = 'create_child'
export const STOP_CONVERSATION = 'stop_conversation'
export const SEND_MESSAGE = 'send_message'
export const ASK = 'ask'
export const ANSWER = 'answer'

export type LineageTool =
  | typeof CREATE_CHILD
  | typeof STOP_CONVERSATION
  | typeof SEND_MESSAGE
  | typeof ASK
  | typeof ANSWER

export const LINEAGE_TOOLS: readonly LineageTool[] = [
  CREATE_CHILD,
  STOP_CONVERSATION,
  SEND_MESSAGE,
  ASK,
  ANSWER,
]

export const isLineageTool = (name: string): name is LineageTool =>
  (LINEAGE_TOOLS as readonly string[]).includes(name)

/** The input of a lineage call, once checked. `conversation` is still as the model wrote it. */
export type LineageCall =
  | { tool: typeof CREATE_CHILD; name: string; task: string }
  | { tool: typeof STOP_CONVERSATION; conversation: string }
  | { tool: typeof SEND_MESSAGE; conversation: string; text: string }
  | { tool: typeof ASK; conversation: string; question: string }
  | { tool: typeof ANSWER; conversation: string; question: string; text: string }

/** The checked call, or what is wrong with the input, worded for the model. */
export function parseCall(tool: LineageTool, input: unknown): LineageCall | { error: string } {
  const record =
    typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  const fields: Record<string, string> = {}
  const need = (...keys: string[]) => {
    const missing = keys.filter((k) => typeof record[k] !== 'string' || record[k] === '')
    for (const k of keys) if (typeof record[k] === 'string') fields[k] = record[k]
    return missing.length === 0 ? null : `The input needs ${missing.join(' and ')} as text.`
  }
  const get = (k: string) => fields[k] ?? ''
  switch (tool) {
    case CREATE_CHILD: {
      const error = need('name', 'task')
      if (error) return { error }
      if (get('name').includes('/')) return { error: 'A name cannot contain "/".' }
      return { tool, name: get('name'), task: get('task') }
    }
    case STOP_CONVERSATION: {
      const error = need('conversation')
      return error ? { error } : { tool, conversation: get('conversation') }
    }
    case SEND_MESSAGE: {
      const error = need('conversation', 'text')
      return error ? { error } : { tool, conversation: get('conversation'), text: get('text') }
    }
    case ASK: {
      const error = need('conversation', 'question')
      return error
        ? { error }
        : { tool, conversation: get('conversation'), question: get('question') }
    }
    case ANSWER: {
      const error = need('conversation', 'question', 'text')
      return error
        ? { error }
        : {
            tool,
            conversation: get('conversation'),
            question: get('question'),
            text: get('text'),
          }
    }
  }
}

/** Where a conversation sits: its ancestors, parent first and root last. */
export type Place = { id: string; ancestors: readonly string[] }

export const rootOf = (place: Place): string => place.ancestors.at(-1) ?? place.id

/** What a lineage rule decides from. */
export type LineageFacts = {
  caller: Place
  /** The conversation the call acts on, for every tool but `create_child`. */
  target?: Place
  /** Messages between agents the caller's tree may still send. */
  budgetLeft: number
  /** For `create_child`: the depth below its root that the tree may reach, if limited. */
  maxDepth?: number
  /** For `answer`: whether the target has an open question with that identifier for the caller. */
  askedCaller?: boolean
  /**
   * For `ask`: whether the target waits, through awaited questions or tasks, possibly by way of
   * other conversations, for the caller. It then cannot read a question before the caller answers.
   */
  awaitsCaller?: boolean
}

export type LineageDecision = { answer: 'allow' } | { answer: 'deny'; reason: string }

const deny = (reason: string): LineageDecision => ({ answer: 'deny', reason })
const ALLOW: LineageDecision = { answer: 'allow' }

export const BUDGET_SPENT = 'The budget for messages between agents in this tree is spent.'

/** The tools whose use counts against the tree's budget. */
export const SPENDS_BUDGET: readonly LineageTool[] = [CREATE_CHILD, SEND_MESSAGE, ASK]

/**
 * The lineage rules. A conversation may create children, down to the tree's maximum depth; stop only its own descendants, whose
 * subtrees stop with them; message or ask any other conversation of its tree; and answer only a
 * question or task given to it. It may not ask a conversation that waits for it, which could never
 * read the question. Creating, messaging and asking each spend one message of the tree's budget,
 * and are denied once it is spent. Answers are free, so that a question asked within the budget can
 * always be answered.
 */
export function decideLineage(tool: LineageTool, facts: LineageFacts): LineageDecision {
  if (SPENDS_BUDGET.includes(tool) && facts.budgetLeft <= 0) {
    return deny(BUDGET_SPENT)
  }
  if (tool === CREATE_CHILD) {
    const depth = facts.caller.ancestors.length + 1
    return facts.maxDepth !== undefined && depth > facts.maxDepth
      ? deny(`The tree cannot grow deeper: its maximum depth is ${facts.maxDepth}.`)
      : ALLOW
  }
  const target = facts.target
  if (!target) return deny('The call names no conversation.')
  if (target.id === facts.caller.id) return deny('A conversation cannot do this to itself.')
  if (tool === STOP_CONVERSATION) {
    return target.ancestors.includes(facts.caller.id)
      ? ALLOW
      : deny('A conversation can stop only its children and their descendants.')
  }
  if (rootOf(target) !== rootOf(facts.caller)) {
    return deny('That conversation is not in the same tree.')
  }
  if (tool === ANSWER && facts.askedCaller !== true) {
    return deny('That conversation has no open question or task with this identifier for you.')
  }
  if (tool === ASK && facts.awaitsCaller === true) {
    return deny(
      `That conversation is waiting for your answer and cannot read a question before it. Use ${ANSWER} or ${SEND_MESSAGE} instead.`,
    )
  }
  return ALLOW
}

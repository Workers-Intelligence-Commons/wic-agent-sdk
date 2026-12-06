// An application in miniature: one harness serving every conversation, the lineage tools and rules,
// an in-memory tree and budget, and a queue that delivers inputs one after another.

import { Effect, Stream } from 'effect'

import {
  type AssistantPart,
  combineTools,
  createHarness,
  type Input,
  type Item,
  memoryJournal,
  type ModelPort,
  type ModelRequest,
  type ToolRun,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'
import { rulesPermissions } from '@workers-intelligence-commons/harness/permissions'

import {
  LINEAGE_META,
  type LineagePort,
  lineagePermissions,
  type Question,
  lineageTools,
} from '@workers-intelligence-commons/lineage'

export type Script = (request: ModelRequest, n: number) => AssistantPart[]

export const say = (text: string): AssistantPart[] => [{ type: 'text', text }]
export const call = (callId: string, tool: string, input: unknown): AssistantPart[] => [
  { type: 'tool_call', callId, tool, input },
]

/** The tree and the budget, kept by the application. */
export function memoryTree(budget: number) {
  const parents = new Map<string, string>()
  const children = new Map<string, string[]>()
  const left = new Map<string, number>()
  const charged = new Set<string>()
  const stopped: string[] = []
  const created: string[] = []
  const queue: { conversationId: string; input: Input }[] = []
  let questions: Question[] = []
  const results = new Map<string, ToolRun>()
  const port: LineagePort = {
    create: ({ id, parent }) =>
      Effect.sync(() => {
        created.push(id)
        parents.set(id, parent)
        children.set(parent, [...(children.get(parent) ?? []), id])
      }),
    parentOf: (id) => Effect.succeed(parents.get(id) ?? null),
    childrenOf: (id) => Effect.succeed(children.get(id) ?? []),
    deliver: (conversationId, input) =>
      Effect.sync(() => void queue.push({ conversationId, input })),
    stop: (id) => Effect.sync(() => void stopped.push(id)),
    budgetLeft: (tree) => Effect.succeed(left.get(tree) ?? budget),
    spend: (tree, key) =>
      Effect.sync(() => {
        if (charged.has(`${tree} ${key}`)) return true
        const now = left.get(tree) ?? budget
        if (now <= 0) return false
        left.set(tree, now - 1)
        charged.add(`${tree} ${key}`)
        return true
      }),
    openQuestion: (question) => Effect.sync(() => void questions.push(question)),
    closeQuestion: (asker, callId) =>
      Effect.sync(() => {
        const found = questions.find((q) => q.asker === asker && q.callId === callId)
        questions = questions.filter((q) => q !== found)
        return found ?? null
      }),
    questionsOf: (id) =>
      Effect.sync(() => questions.filter((q) => q.asker === id || q.addressee === id)),
    resultOf: (id, callId) => Effect.sync(() => results.get(`${id} ${callId}`) ?? null),
    keepResult: (id, callId, result) =>
      Effect.sync(() => void results.set(`${id} ${callId}`, result)),
  }
  return {
    port,
    questions: () => questions,
    stopped,
    created,
    queue,
    link: (child: string, parent: string) => {
      parents.set(child, parent)
      children.set(parent, [...(children.get(parent) ?? []), child])
    },
  }
}

const appTool: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: { type: 'object' },
  modes: ['awaited'],
}

function scriptedModel(scripts: Record<string, Script>, seen: ModelRequest[]): ModelPort {
  const counts = new Map<string, number>()
  return {
    contextSize: 100_000,
    reasoningLevels: [],
    stream: (request) =>
      Stream.unwrap(
        Effect.sync(() => {
          seen.push(request)
          const n = counts.get(request.conversationId) ?? 0
          counts.set(request.conversationId, n + 1)
          const script = scripts[request.conversationId] ?? (() => say('Nothing to do.'))
          return Stream.fromIterable(
            script(request, n).map((part) => ({ type: 'part', part }) as const),
          )
        }),
      ),
  }
}

export function world(scripts: Record<string, Script>, budget = 10, maxDepth?: number) {
  const tree = memoryTree(budget)
  const journal = memoryJournal()
  const requests: ModelRequest[] = []
  const harness = createHarness({
    model: scriptedModel(scripts, requests),
    tools: combineTools(
      { list: () => Effect.succeed([appTool]), run: () => Effect.die('unused') },
      lineageTools({ port: tree.port }),
    ),
    permissions: lineagePermissions({
      port: tree.port,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      otherwise: rulesPermissions({
        rules: [{ meta: LINEAGE_META, answer: 'allow' }],
        otherwise: { answer: 'deny', reason: 'Not allowed.' },
      }),
    }),
    journal,
  })
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const at = () => new Date((clock += 1000)).toISOString()

  async function sendNow(conversationId: string, input: Input) {
    for await (const event of harness.send(conversationId, input)) {
      if (event.type === 'failed') throw new Error(`send failed: ${event.failure._tag}`)
    }
  }

  /** Sends a message from the person, then every input the conversations deliver to each other. */
  async function run(conversationId: string, text: string) {
    await sendNow(conversationId, { type: 'message', parts: [{ type: 'text', text }], at: at() })
    for (let next = tree.queue.shift(); next; next = tree.queue.shift()) {
      await sendNow(next.conversationId, next.input)
    }
  }

  const items = (conversationId: string): Item[] => journal.items(conversationId)
  const results = (conversationId: string) =>
    items(conversationId).flatMap((i) =>
      i.kind === 'tool_result' || i.kind === 'tool_outcome'
        ? [
            {
              callId: i.callId,
              text: i.output.map((p) => (p.type === 'text' ? p.text : '')).join(''),
              isError: i.isError === true,
            },
          ]
        : [],
    )
  return { tree, run, items, results, requests }
}

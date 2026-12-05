// The `ask_user` tool: the model asks the person a question, and the application brings back the
// answer as the call's outcome. The tool runs nowhere: its outcome always arrives as an input.

import {
  type Input,
  type Part,
  ToolFailed,
  type ToolsPort,
  type ToolSpec,
} from '@workers-intelligence-commons/harness'
import { Effect } from 'effect'

export const ASK_USER_TOOL = 'ask_user'

export type AskOption = { label: string; description?: string; preview?: string }

export type AskField = {
  name: string
  label: string
  type: 'string' | 'number' | 'boolean' | 'choice'
  /** The values offered when `type` is `choice`. */
  options?: string[]
  required?: boolean
}

/** A question as the model asked it. */
export type AskUserInput =
  | { kind: 'choice' | 'multiple'; question: string; options: AskOption[] }
  | { kind: 'text'; question: string; placeholder?: string }
  | { kind: 'confirm'; question: string }
  | { kind: 'form'; question: string; fields: AskField[] }

/** The person's answer, as the application collects it, by kind of question. */
export type AskUserAnswer =
  | { kind: 'choice'; label: string }
  | { kind: 'multiple'; labels: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'confirm'; yes: boolean }
  | { kind: 'form'; values: Record<string, string | number | boolean> }

const KINDS = ['choice', 'multiple', 'text', 'confirm', 'form'] as const
const FIELD_TYPES = ['string', 'number', 'boolean', 'choice'] as const

const optionSchema = {
  type: 'object',
  properties: {
    label: { type: 'string' },
    description: { type: 'string' },
    preview: { type: 'string', description: 'Shown while the option is in view.' },
  },
  required: ['label'],
}

const fieldSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    label: { type: 'string' },
    type: { type: 'string', enum: [...FIELD_TYPES] },
    options: { type: 'array', items: { type: 'string' }, description: 'For a choice field.' },
    required: { type: 'boolean' },
  },
  required: ['name', 'label', 'type'],
}

// One flat schema rather than a `oneOf` per kind, because several providers refuse `oneOf` at the
// top of a tool's input; `readQuestion` checks what each kind needs.
export const askUserSpec: ToolSpec = {
  name: ASK_USER_TOOL,
  description:
    'Ask the person a question and get their answer: single or multiple choice (needs options), free text, a yes or no confirmation, or a form with typed fields (needs fields).',
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: [...KINDS] },
      question: { type: 'string' },
      options: { type: 'array', items: optionSchema, description: 'For choice and multiple.' },
      placeholder: { type: 'string', description: 'For text.' },
      fields: { type: 'array', items: fieldSchema, description: 'For form.' },
    },
    required: ['kind', 'question'],
  },
  modes: ['awaited', 'background'],
  annotations: { readOnlyHint: true, openWorldHint: false },
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isOption = (value: unknown): value is AskOption =>
  isRecord(value) &&
  typeof value.label === 'string' &&
  (value.description === undefined || typeof value.description === 'string') &&
  (value.preview === undefined || typeof value.preview === 'string')

const isField = (value: unknown): value is AskField =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  typeof value.label === 'string' &&
  FIELD_TYPES.includes(value.type as AskField['type']) &&
  (value.options === undefined ||
    (Array.isArray(value.options) && value.options.every((o) => typeof o === 'string'))) &&
  (value.required === undefined || typeof value.required === 'boolean') &&
  (value.type !== 'choice' || (Array.isArray(value.options) && value.options.length > 0))

/**
 * The question in a call's input, or why it is not one. Keys the question does not use, such as
 * the background argument, are dropped.
 */
export function readQuestion(input: unknown): { question: AskUserInput } | { error: string } {
  if (!isRecord(input) || typeof input.question !== 'string')
    return { error: 'The input needs a question, as text.' }
  const question = input.question
  switch (input.kind) {
    case 'choice':
    case 'multiple': {
      const options = input.options
      if (!Array.isArray(options) || options.length === 0 || !options.every(isOption))
        return { error: `A ${input.kind} question needs options, each with a label.` }
      return { question: { kind: input.kind, question, options } }
    }
    case 'text':
      if (input.placeholder !== undefined && typeof input.placeholder !== 'string')
        return { error: 'The placeholder must be text.' }
      return {
        question: {
          kind: 'text',
          question,
          ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
        },
      }
    case 'confirm':
      return { question: { kind: 'confirm', question } }
    case 'form': {
      const fields = input.fields
      if (!Array.isArray(fields) || fields.length === 0 || !fields.every(isField))
        return {
          error:
            'A form needs fields, each with a name, a label and a type; a choice field needs options.',
        }
      return { question: { kind: 'form', question, fields } }
    }
    default:
      return { error: `The kind must be one of ${KINDS.join(', ')}.` }
  }
}

/**
 * Tools port that serves `ask_user`. A valid question reports the call as running: the
 * application shows it from the call's input (see `readQuestion`) and sends the answer with
 * `answerInput`. An invalid question ends the call at once with an error the model can read.
 */
export const askUserTools: ToolsPort = {
  list: () => Effect.succeed([askUserSpec]),
  run: (request) => {
    if (request.tool !== ASK_USER_TOOL)
      return Effect.fail(new ToolFailed({ message: `No tool named ${request.tool}.` }))
    const read = readQuestion(request.input)
    return Effect.succeed(
      'error' in read
        ? { type: 'done', output: [{ type: 'text', text: read.error }], isError: true }
        : { type: 'running' },
    )
  },
}

const shown = (value: string | number | boolean): string =>
  typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value)

/** The answer in the person's words: the model reads it as what they said. */
export function answerParts(answer: AskUserAnswer): Part[] {
  return [{ type: 'text', text: answerText(answer) }]
}

function answerText(answer: AskUserAnswer): string {
  switch (answer.kind) {
    case 'choice':
      return answer.label
    case 'multiple':
      return answer.labels.length > 0 ? answer.labels.join(', ') : 'None of them.'
    case 'text':
      return answer.text
    case 'confirm':
      return answer.yes ? 'Yes.' : 'No.'
    case 'form':
      return Object.entries(answer.values)
        .map(([name, value]) => `${name}: ${shown(value)}`)
        .join('\n')
  }
}

/** The input that brings the answer to an `ask_user` call back to the conversation. */
export function answerInput(callId: string, answer: AskUserAnswer, at: string): Input {
  return { type: 'tool_outcome', callId, output: answerParts(answer), at }
}

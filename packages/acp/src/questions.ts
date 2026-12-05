// Asks the person an `ask_user` question through the editor. A yes-or-no question and a single
// choice fit a permission request, which every editor shows; the other kinds need a form.

import type * as acp from '@agentclientprotocol/sdk'
import {
  type AskUserAnswer,
  type AskUserInput,
  readQuestion,
} from '@workers-intelligence-commons/question-tools'

/** The answer, `cancelled` when the editor cancelled the turn, or why the editor cannot ask. */
export type Asked = { answer: AskUserAnswer } | { cancelled: true } | { error: string }

const NO_ANSWER: AskUserAnswer = { kind: 'text', text: 'I prefer not to answer.' }

const stringOf = (value: unknown) =>
  typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)

export async function askThroughEditor(
  editor: acp.AgentContext,
  target: { sessionId: string; toolCallId: string },
  input: unknown,
  forms: boolean,
  signal: AbortSignal,
): Promise<Asked> {
  const read = readQuestion(input)
  if ('error' in read) return { error: read.error }
  const question = read.question
  const choose = async (options: acp.PermissionOption[]) => {
    const response = await editor.request(
      'session/request_permission',
      {
        sessionId: target.sessionId,
        toolCall: { toolCallId: target.toolCallId, title: question.question },
        options,
      },
      { cancellationSignal: signal },
    )
    return response.outcome.outcome === 'selected' ? response.outcome.optionId : null
  }

  if (question.kind === 'confirm') {
    const choice = await choose([
      { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
      { optionId: 'no', name: 'No', kind: 'reject_once' },
    ])
    if (choice === null) return { cancelled: true }
    return { answer: { kind: 'confirm', yes: choice === 'yes' } }
  }
  if (question.kind === 'choice' && !forms) {
    const choice = await choose(
      question.options.map((o, i) => ({ optionId: String(i), name: o.label, kind: 'allow_once' })),
    )
    if (choice === null) return { cancelled: true }
    const picked = question.options[Number(choice)]
    return { answer: picked ? { kind: 'choice', label: picked.label } : NO_ANSWER }
  }
  if (!forms) return { error: 'The editor cannot show this kind of question.' }

  const response = await editor.request(
    'elicitation/create',
    {
      mode: 'form',
      sessionId: target.sessionId,
      toolCallId: target.toolCallId,
      message: question.question,
      requestedSchema: formSchema(question),
    },
    { cancellationSignal: signal },
  )
  if (response.action === 'cancel') return { cancelled: true }
  if (response.action !== 'accept') return { answer: NO_ANSWER }
  const content = ('content' in response ? response.content : undefined) ?? {}
  return { answer: answerOf(question, content as Record<string, unknown>) }
}

function formSchema(question: AskUserInput): acp.ElicitationSchema {
  if (question.kind === 'form') {
    return {
      type: 'object',
      properties: Object.fromEntries(
        question.fields.map((f) => [
          f.name,
          f.type === 'choice'
            ? { type: 'string', title: f.label, enum: f.options ?? [] }
            : { type: f.type, title: f.label },
        ]),
      ),
      required: question.fields.filter((f) => f.required).map((f) => f.name),
    } as acp.ElicitationSchema
  }
  const labels = 'options' in question ? question.options.map((o) => o.label) : []
  const answer =
    question.kind === 'choice'
      ? { type: 'string', enum: labels }
      : question.kind === 'multiple'
        ? { type: 'array', items: { type: 'string', enum: labels } }
        : { type: 'string' }
  return {
    type: 'object',
    properties: { answer },
    required: ['answer'],
  } as acp.ElicitationSchema
}

function answerOf(question: AskUserInput, content: Record<string, unknown>): AskUserAnswer {
  switch (question.kind) {
    case 'choice':
      return { kind: 'choice', label: stringOf(content.answer) }
    case 'multiple':
      return {
        kind: 'multiple',
        labels: Array.isArray(content.answer) ? content.answer.map(String) : [],
      }
    case 'confirm':
      return { kind: 'confirm', yes: content.answer === true }
    case 'text':
      return { kind: 'text', text: stringOf(content.answer) }
    case 'form':
      return {
        kind: 'form',
        values: Object.fromEntries(
          Object.entries(content).filter((e): e is [string, string | number | boolean] =>
            ['string', 'number', 'boolean'].includes(typeof e[1]),
          ),
        ),
      }
  }
}

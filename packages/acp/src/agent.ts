// An ACP agent over any harness: an editor's session is a conversation, its prompt is a message,
// and whatever the harness then waits for that the editor can settle (a pending permission, a call
// the application routes to the editor's files or terminal, an `ask_user` question) is asked of the
// editor and sent back as an input, until the harness waits for nothing the editor can give.

import * as acp from '@agentclientprotocol/sdk'
import {
  type CallState,
  type FinalState,
  type Harness,
  type HarnessEvent,
  type Input,
  type Part,
  reachedTool,
  type SendFailure,
} from '@workers-intelligence-commons/harness'
import { ASK_USER_TOOL, answerInput } from '@workers-intelligence-commons/question-tools'
import { Cause, Effect, Exit, Stream } from 'effect'

import {
  type EditorCall,
  type EditorCapabilities,
  editorOffers,
  type EditorRoutes,
  readEditorCall,
} from './editor-tools.ts'
import { askThroughEditor } from './questions.ts'
import { type Presenter, presenter, toolKind, toolTitle, toParts } from './updates.ts'

export type AcpAgentOptions = {
  /**
   * Builds the harness once the editor has said what it offers, at `initialize`. Its tools usually
   * combine the application's own, `editorToolsPort` over the tools it routes to the editor, and,
   * for questions, `askUserTools`.
   */
  harness: (editor: EditorCapabilities) => Harness
  /**
   * The application's tools that the editor carries out, by name. A call to one of them runs on
   * the editor when the editor offers its operation; otherwise it is left to the application.
   */
  editorRoutes?: EditorRoutes
  /** The current time, as an ISO 8601 date, which every input carries. */
  now: () => string
  /** The conversation behind a new session; it becomes the session's identifier. */
  newConversationId: (session: { cwd: string }) => string
  agentInfo?: { name: string; version: string }
}

/** Who a decision taken in the editor is recorded as coming from. */
export const EDITOR_DECIDER = 'editor'

type Session = {
  cwd: string
  presenter: Presenter
  /** Aborts the prompt turn in progress, if any. */
  turn?: AbortController
}

/** What settling one waiting call led to. */
type Settled = { input: Input } | { cancelled: true } | undefined

export function capabilitiesOf(client: acp.ClientCapabilities | undefined): EditorCapabilities {
  return {
    readTextFile: client?.fs?.readTextFile === true,
    writeTextFile: client?.fs?.writeTextFile === true,
    terminal: client?.terminal === true,
    forms: client?.elicitation?.form != null,
  }
}

const describe = (failure: SendFailure) =>
  failure._tag === 'UnknownCall'
    ? `unknown call ${failure.callId}`
    : failure._tag === 'JournalConflict'
      ? 'the conversation was written to by someone else'
      : failure._tag === 'AdapterCrashed'
        ? `the ${failure.port} adapter crashed`
        : failure.message

const isAbsolute = (path: string) => path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
const absolute = (cwd: string, path: string) =>
  isAbsolute(path) ? path : `${cwd.replace(/[\\/]+$/, '')}/${path}`

const textParts = (text: string): Part[] => [{ type: 'text', text }]
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The ACP agent. One app serves one editor connection: the harness is built at its `initialize`,
 * and the sessions it opens live as long as the connection.
 */
export function acpAgent(options: AcpAgentOptions): acp.AgentApp {
  let harness: Harness | undefined
  let capabilities: EditorCapabilities | undefined
  const sessions = new Map<string, Session>()

  const ready = () => {
    if (!harness || !capabilities)
      throw acp.RequestError.invalidRequest(undefined, 'not initialized')
    return { harness, capabilities }
  }
  const sessionOf = (sessionId: string) => {
    const session = sessions.get(sessionId)
    if (!session) throw acp.RequestError.sessionNotFound(sessionId)
    return session
  }

  /** One call to `send`, its events shown to the editor in order; aborting interrupts it. */
  async function send(
    editor: acp.AgentContext,
    sessionId: string,
    session: Session,
    input: Input,
    signal?: AbortSignal,
  ): Promise<FinalState | 'interrupted'> {
    const current = ready().harness
    let final: FinalState | undefined
    const show = (event: HarnessEvent) =>
      Effect.promise(async () => {
        if (event.type === 'final') final = event.final
        for (const update of session.presenter.event(event))
          await editor.notify('session/update', { sessionId, update })
      })
    const exit = await Effect.runPromiseExit(
      Stream.runForEach(current.effect.send(sessionId, input), show),
      signal ? { signal } : undefined,
    )
    if (Exit.isSuccess(exit)) {
      if (!final) throw acp.RequestError.internalError(undefined, 'the harness gave no final state')
      return final
    }
    if (Cause.hasInterruptsOnly(exit.cause)) return 'interrupted'
    const found = Cause.findError(exit.cause)
    const message =
      found._tag === 'Success' ? describe(found.success) : messageOf(Cause.squash(exit.cause))
    throw acp.RequestError.internalError(undefined, message)
  }

  /** Runs a call on the editor; its outcome, or an error the model can read. */
  async function runOnEditor(
    editor: acp.AgentContext,
    sessionId: string,
    session: Session,
    callId: string,
    call: EditorCall,
    signal: AbortSignal,
  ): Promise<{ output: Part[]; isError?: boolean }> {
    const request = { cancellationSignal: signal }
    switch (call.operation) {
      case 'read_text_file': {
        const { content } = await editor.request(
          'fs/read_text_file',
          {
            sessionId,
            path: absolute(session.cwd, call.path),
            ...(call.line === undefined ? {} : { line: call.line }),
            ...(call.limit === undefined ? {} : { limit: call.limit }),
          },
          request,
        )
        return { output: textParts(content) }
      }
      case 'write_text_file': {
        const path = absolute(session.cwd, call.path)
        await editor.request(
          'fs/write_text_file',
          { sessionId, path, content: call.content },
          request,
        )
        return { output: textParts(`Written: ${path}`) }
      }
      case 'run_command': {
        const terminal = await editor.createTerminal(
          {
            sessionId,
            command: call.command,
            args: call.args,
            cwd: call.cwd === undefined ? session.cwd : absolute(session.cwd, call.cwd),
          },
          request,
        )
        const kill = () => void terminal.kill().catch(() => {})
        signal.addEventListener('abort', kill, { once: true })
        try {
          // The editor shows the terminal's output live inside the call.
          await editor.notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: callId,
              content: [{ type: 'terminal', terminalId: terminal.id }],
            },
          })
          const exit = await terminal.waitForExit()
          const { output } = await terminal.currentOutput()
          const code = exit.exitCode ?? null
          return {
            output: textParts(`${output}\n[exit code: ${code ?? exit.signal ?? 'unknown'}]`),
            ...(code === 0 ? {} : { isError: true }),
          }
        } finally {
          signal.removeEventListener('abort', kill)
          await terminal.release().catch(() => {})
        }
      }
    }
  }

  /** Asks the editor for what one waiting call needs, if the editor can give it. */
  async function settle(
    editor: acp.AgentContext,
    sessionId: string,
    session: Session,
    call: CallState,
    signal: AbortSignal,
  ): Promise<Settled> {
    const { forms } = ready().capabilities
    const reached = reachedTool(call, session.presenter.toolMode)

    if (call.permission === 'pending') {
      const response = await editor.request(
        'session/request_permission',
        {
          sessionId,
          toolCall: {
            toolCallId: call.callId,
            title: toolTitle(reached.tool, reached.input),
            kind: toolKind(options.editorRoutes?.[reached.tool]),
            status: 'pending',
            rawInput: reached.input,
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Refuse', kind: 'reject_once' },
          ],
        },
        { cancellationSignal: signal },
      )
      if (response.outcome.outcome === 'cancelled') return { cancelled: true }
      return {
        input: {
          type: 'permission',
          callId: call.callId,
          decision:
            response.outcome.optionId === 'allow'
              ? { answer: 'allow' }
              : { answer: 'deny', reason: 'The person refused in the editor.' },
          decidedBy: EDITOR_DECIDER,
          at: options.now(),
        },
      }
    }

    if (call.permission !== 'allow' || !call.running) return undefined

    const operation = options.editorRoutes?.[reached.tool]
    if (operation && editorOffers(ready().capabilities, operation)) {
      const parsed = readEditorCall(operation, reached.input)
      let outcome: { output: Part[]; isError?: boolean }
      if ('error' in parsed) outcome = { output: textParts(parsed.error), isError: true }
      else {
        try {
          outcome = await runOnEditor(editor, sessionId, session, call.callId, parsed, signal)
        } catch (error) {
          if (signal.aborted) return { cancelled: true }
          outcome = { output: textParts(messageOf(error)), isError: true }
        }
      }
      if (signal.aborted) return { cancelled: true }
      return {
        input: {
          type: 'tool_outcome',
          callId: call.callId,
          ...outcome,
          at: options.now(),
        },
      }
    }

    if (reached.tool === ASK_USER_TOOL) {
      let asked
      try {
        asked = await askThroughEditor(
          editor,
          { sessionId, toolCallId: call.callId },
          reached.input,
          forms,
          signal,
        )
      } catch (error) {
        if (signal.aborted) return { cancelled: true }
        asked = { error: messageOf(error) }
      }
      if ('cancelled' in asked || signal.aborted) return { cancelled: true }
      if ('error' in asked) {
        return {
          input: {
            type: 'tool_outcome',
            callId: call.callId,
            output: textParts(asked.error),
            isError: true,
            at: options.now(),
          },
        }
      }
      return { input: answerInput(call.callId, asked.answer, options.now()) }
    }

    return undefined
  }

  /** The next input for the first waiting call the editor can settle, in the order given. */
  async function settleWaiting(
    editor: acp.AgentContext,
    sessionId: string,
    session: Session,
    callIds: readonly string[],
    signal: AbortSignal,
  ): Promise<Settled> {
    const state = await ready().harness.replay(sessionId)
    if ('_tag' in state) throw acp.RequestError.internalError(undefined, describe(state))
    for (const callId of callIds) {
      const call = state.calls.find((c) => c.callId === callId)
      if (!call) continue
      const settled = await settle(editor, sessionId, session, call, signal)
      if (settled) return settled
    }
    return undefined
  }

  /** A prompt turn: the message, then every input the editor settles, until nothing is left. */
  async function turn(
    editor: acp.AgentContext,
    sessionId: string,
    session: Session,
    first: Input,
    signal: AbortSignal,
  ): Promise<acp.StopReason> {
    const interrupt = async () => {
      await send(editor, sessionId, session, { type: 'interrupt', at: options.now() })
      return 'cancelled' as const
    }
    let input = first
    while (true) {
      const final = await send(editor, sessionId, session, input, signal)
      if (final === 'interrupted' || signal.aborted) return interrupt()
      // The budget of model calls is spent: the editor decides whether to go on.
      if (final.type === 'call_back') return 'max_turn_requests'
      if (final.type === 'done') return 'end_turn'
      // Calls the editor cannot settle get their outcome from the application, after the turn.
      const settled = await settleWaiting(editor, sessionId, session, final.callIds, signal)
      if (settled && 'cancelled' in settled) return interrupt()
      if (signal.aborted) return interrupt()
      if (!settled) return 'end_turn'
      input = settled.input
    }
  }

  return acp
    .agent({ name: options.agentInfo?.name ?? 'wic-agent' })
    .onRequest('initialize', ({ params }) => {
      capabilities = capabilitiesOf(params.clientCapabilities)
      harness = options.harness(capabilities)
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
        },
        agentInfo: options.agentInfo ?? { name: 'wic-agent', version: '0.0.0' },
        authMethods: [],
      }
    })
    .onRequest('session/new', ({ params }) => {
      ready()
      const sessionId = options.newConversationId({ cwd: params.cwd })
      sessions.set(sessionId, { cwd: params.cwd, presenter: presenter(options.editorRoutes) })
      return { sessionId }
    })
    .onRequest('session/load', async ({ params, client: editor }) => {
      const state = await ready().harness.replay(params.sessionId)
      if ('_tag' in state) throw acp.RequestError.internalError(undefined, describe(state))
      if (state.items.length === 0) throw acp.RequestError.sessionNotFound(params.sessionId)
      const session: Session = { cwd: params.cwd, presenter: presenter(options.editorRoutes) }
      sessions.set(params.sessionId, session)
      for (const item of state.items) {
        for (const update of session.presenter.item(item, true))
          await editor.notify('session/update', { sessionId: params.sessionId, update })
      }
      return {}
    })
    .onRequest('session/prompt', async ({ params, client: editor, signal: requestSignal }) => {
      const session = sessionOf(params.sessionId)
      if (session.turn) throw acp.RequestError.invalidRequest(undefined, 'a prompt is in progress')
      const controller = new AbortController()
      const abort = () => controller.abort()
      requestSignal.addEventListener('abort', abort, { once: true })
      session.turn = controller
      try {
        const message: Input = { type: 'message', parts: toParts(params.prompt), at: options.now() }
        const stopReason = await turn(editor, params.sessionId, session, message, controller.signal)
        return { stopReason }
      } finally {
        requestSignal.removeEventListener('abort', abort)
        delete session.turn
      }
    })
    .onNotification('session/cancel', ({ params }) => {
      sessions.get(params.sessionId)?.turn?.abort()
    })
}

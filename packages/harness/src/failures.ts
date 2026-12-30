// Every failure the harness and its ports can report. Each port has a closed set, and the promise
// entry point returns them as values instead of throwing them.

import { Data } from 'effect'

import type { ModelFailureRecord } from './journal.ts'

export type PortName = 'model' | 'tools' | 'permissions' | 'journal' | 'scripts'

/**
 * A port's adapter failed in a way its port does not name, such as an unexpected throw from a
 * promise-based adapter. `port` is `harness` for a defect in the harness itself.
 */
export class AdapterCrashed extends Data.TaggedError('AdapterCrashed')<{
  port: PortName | 'harness'
  cause: unknown
}> {}

/**
 * The model could not answer, for example because its provider refused or was unreachable.
 * `status` is the provider's HTTP status and `code` its error code, when it gave them.
 * `retryable` says whether the same request may succeed later, as after a rate limit or an
 * outage.
 */
export class ModelFailed extends Data.TaggedError('ModelFailed')<{
  message: string
  retryable: boolean
  status?: number
  code?: string
}> {}

/**
 * The provider stopped the response before its end: at the output token limit, by a content
 * filter, or for another reason it named. None of the response's parts is kept.
 */
export class ModelCutShort extends Data.TaggedError('ModelCutShort')<{
  reason: 'output_limit' | 'content_filter' | 'other'
  message: string
}> {}

/** A tool could not be listed or run. A tool that runs and reports an error returns `isError`. */
export class ToolFailed extends Data.TaggedError('ToolFailed')<{ message: string }> {}

/** The engine could not run a script, or an image could not be kept, for a reason outside it. */
export class ScriptsFailed extends Data.TaggedError('ScriptsFailed')<{ message: string }> {}

export class PermissionsFailed extends Data.TaggedError('PermissionsFailed')<{ message: string }> {}

/** Someone wrote to the conversation after `expectedLast`, so the write was refused. */
export class JournalConflict extends Data.TaggedError('JournalConflict')<{
  conversationId: string
  expectedLast: string | null
}> {}

export class JournalFailed extends Data.TaggedError('JournalFailed')<{ message: string }> {}

/** An outcome or a permission decision named a call the conversation does not hold. */
export class UnknownCall extends Data.TaggedError('UnknownCall')<{ callId: string }> {}

/** An input the harness cannot take, such as one whose time is not a date; nothing is written. */
export class InvalidInput extends Data.TaggedError('InvalidInput')<{ message: string }> {}

export type ModelFailure = ModelFailed | ModelCutShort | AdapterCrashed
export type ToolFailure = ToolFailed | AdapterCrashed
export type ScriptsFailure = ScriptsFailed | AdapterCrashed
export type PermissionsFailure = PermissionsFailed | AdapterCrashed
export type JournalFailure = JournalConflict | JournalFailed | AdapterCrashed

/**
 * Why a call to `send` ended without a final state. A model failure and a failed tool run are not
 * here: they are written into the journal, where the model sees them. A tool failure is here when
 * the tools could not be listed, which leaves nothing to write; the next `send` lists them again.
 */
export type SendFailure =
  | UnknownCall
  | InvalidInput
  | JournalFailure
  | PermissionsFailure
  | ToolFailure

/** A failure in one sentence fragment, for a person or a model to read. */
export function describeFailure(failure: SendFailure | ModelFailure | ScriptsFailure): string {
  switch (failure._tag) {
    case 'UnknownCall':
      return `unknown call ${failure.callId}`
    case 'JournalConflict':
      return 'the conversation was written to by someone else'
    case 'AdapterCrashed':
      return `the ${failure.port} adapter crashed`
    default:
      return failure.message
  }
}

/** What the journal keeps of a model failure. */
export function failureRecord(failure: ModelFailure): ModelFailureRecord {
  switch (failure._tag) {
    case 'ModelFailed': {
      const { retryable, status, code } = failure
      return {
        _tag: 'ModelFailed',
        retryable,
        ...(status !== undefined ? { status } : {}),
        ...(code !== undefined ? { code } : {}),
      }
    }
    case 'ModelCutShort':
      return { _tag: 'ModelCutShort', reason: failure.reason }
    case 'AdapterCrashed':
      return { _tag: 'AdapterCrashed' }
  }
}

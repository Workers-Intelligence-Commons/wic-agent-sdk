// Every failure the harness and its ports can report. Each port has a closed set, and the promise
// entry point returns them as values instead of throwing them.

import { Data } from 'effect'

export type PortName = 'model' | 'tools' | 'permissions' | 'journal'

/**
 * A port's adapter failed in a way its port does not name, such as an unexpected throw from a
 * promise-based adapter. `port` is `harness` for a defect in the harness itself.
 */
export class AdapterCrashed extends Data.TaggedError('AdapterCrashed')<{
  port: PortName | 'harness'
  cause: unknown
}> {}

/** The model could not answer, for example because its provider refused or was unreachable. */
export class ModelFailed extends Data.TaggedError('ModelFailed')<{ message: string }> {}

/** A tool could not be listed or run. A tool that runs and reports an error returns `isError`. */
export class ToolFailed extends Data.TaggedError('ToolFailed')<{ message: string }> {}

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

export type ModelFailure = ModelFailed | AdapterCrashed
export type ToolFailure = ToolFailed | AdapterCrashed
export type PermissionsFailure = PermissionsFailed | AdapterCrashed
export type JournalFailure = JournalConflict | JournalFailed | AdapterCrashed

/**
 * Why a call to `send` ended without a final state. Model and tool failures are not here: they are
 * written into the journal, where the model sees them.
 */
export type SendFailure =
  | UnknownCall
  | InvalidInput
  | JournalFailure
  | PermissionsFailure
  | ToolFailure

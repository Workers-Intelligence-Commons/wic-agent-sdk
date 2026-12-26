// What the harness gives the engine of the script mode for one run of a script, and what comes back.

/** What one script may use. Sizes are in characters of JSON. */
export type ScriptLimits = {
  /** Time the script computes, all its stretches between two waits together. */
  computeMs: number
  memoryBytes: number
  calls: number
  /** The input of one call. */
  inputChars: number
  /** Of the inputs of all its calls together. */
  inputsChars: number
  /** All the results the script receives together. */
  answersChars: number
  /** What the script returns. */
  resultChars: number
}

export const DEFAULT_SCRIPT_LIMITS: ScriptLimits = {
  computeMs: 2_000,
  // Room for the engine, for its image and for the application in the 128 MB of a Worker.
  memoryBytes: 16 * 1024 * 1024,
  calls: 100,
  inputChars: 64_000,
  inputsChars: 1_000_000,
  answersChars: 4_000_000,
  resultChars: 100_000,
}

/** The result of a call: `call` is its place among the calls of the script, from 0. */
export type ScriptAnswer = {
  call: number
  /** When the result came, in milliseconds since 1970: the script's clock from then on. */
  at: number
  /** Whether the call gives `value`, or throws with `value` as its message. */
  ok: boolean
  value: string
}

export type ScriptJob = {
  /** The body of an async function, which calls `functions.<name>(input)`. */
  script: string
  /** The script's clock when it starts, in milliseconds since 1970. */
  startedAt: number
  /** The same seed gives the script the same random numbers. */
  seed: string
  /** The calls the script made before, in order. It must make them again, and gets their answers. */
  calls: readonly { name: string; input: unknown }[]
  /** The answers, in the order the script receives them. */
  answers: readonly ScriptAnswer[]
  /**
   * An image this engine gave of the same script, once it had received the first `received`
   * answers. The engine starts again from the script when it cannot use it.
   */
  image?: { bytes: Uint8Array; received: number }
  limits: ScriptLimits
}

/**
 * Why a script ended without a result: it threw or does not parse (`error`), passed a limit
 * (`time`, `memory`, `calls`, `input`, `result`), waits for something that cannot come (`stuck`),
 * returned something that is not JSON (`not_data`), or did not make the recorded calls again
 * (`changed`).
 */
export type ScriptEnd =
  | 'error'
  | 'time'
  | 'memory'
  | 'calls'
  | 'input'
  | 'result'
  | 'stuck'
  | 'not_data'
  | 'changed'

export type ScriptStep =
  /** `value` is undefined when the script returns nothing. */
  | { type: 'done'; value: unknown }
  /** The script waits: `calls` are those it made since the recorded ones. */
  | { type: 'waiting'; calls: readonly { name: string; input: unknown }[]; image?: Uint8Array }
  /** `message` is for the author of the script, and says where in the script it happened. */
  | { type: 'failed'; reason: ScriptEnd; message: string }

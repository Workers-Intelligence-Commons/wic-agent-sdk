// Fitting a request to the model: how much of its context the view may take, and which reasoning
// level it accepts. Pure.

import { REASONING_LEVELS, type ReasoningLevel } from './journal.ts'

/**
 * Characters per token, low on purpose: the harness estimates sizes in characters, and an
 * estimate that runs short would let a request exceed the model's context.
 */
export const CHARS_PER_TOKEN = 3
/** Share of the context kept for the response. */
export const RESPONSE_SHARE = 0.25

/**
 * Size of the view, in characters, beyond which the past is summarized: what the model's context
 * leaves once the instructions, the tool list and the room for the response are taken.
 */
export function compactionThreshold(
  contextSize: number,
  prefixChars: number,
  configured: number | undefined,
): number {
  const fromModel = Math.max(
    0,
    Math.floor(contextSize * CHARS_PER_TOKEN * (1 - RESPONSE_SHARE)) - prefixChars,
  )
  return configured === undefined ? fromModel : Math.min(configured, fromModel)
}

const rank = (level: ReasoningLevel) => REASONING_LEVELS.indexOf(level)

/** The supported level closest to the chosen one, the lower one on a tie. */
export function closestReasoning(
  chosen: ReasoningLevel | undefined,
  supported: readonly ReasoningLevel[],
): ReasoningLevel | undefined {
  if (chosen === undefined || supported.includes(chosen)) return chosen
  const distance = (level: ReasoningLevel) => Math.abs(rank(level) - rank(chosen))
  return supported.toSorted((a, b) => distance(a) - distance(b) || rank(a) - rank(b))[0]
}

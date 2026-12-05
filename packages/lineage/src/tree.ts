// Reading the tree through the port: where a conversation sits, which one a call names, and the
// subtree a stop reaches.

import { Effect } from 'effect'

import type { Trust } from '@workers-intelligence-commons/harness'

import type { LineageFailure, LineagePort } from './port.ts'
import type { Place } from './rules.ts'

export type LineageOptions = {
  port: LineagePort
  /** The trust given to a message from another agent. Default `known`. */
  trust?: Trust
  /**
   * The identifier of a new child, from its parent and the `create_child` call that created it.
   * Default `parent/callId`.
   */
  childId?: (parent: string, callId: string) => string
  /**
   * How many levels below its root a tree may grow: a root is at depth 0, its children at 1. A
   * conversation at this depth cannot create children. No limit when absent.
   */
  maxDepth?: number
}

export const childIdOf = (options: LineageOptions, parent: string, callId: string): string =>
  options.childId ? options.childId(parent, callId) : `${parent}/${callId}`

/** Bounds the walk up, so that links that form a cycle cannot hold a call forever. */
const MAX_DEPTH = 1000

export function placeOf(
  port: LineagePort,
  conversationId: string,
): Effect.Effect<Place, LineageFailure> {
  return Effect.gen(function* () {
    const ancestors: string[] = []
    let current = conversationId
    while (ancestors.length < MAX_DEPTH) {
      const parent = yield* port.parentOf(current)
      if (parent === null || parent === conversationId || ancestors.includes(parent)) break
      ancestors.push(parent)
      current = parent
    }
    return { id: conversationId, ancestors }
  })
}

/**
 * The conversation a call names: one of the caller's children when `reference` is the identifier
 * of the `create_child` call that created it, otherwise `reference` itself as an identifier. A
 * model knows its own call identifiers, not always its conversation's, so it can reach a child
 * created in the background, whose receipt carries nothing, from the start.
 */
export function resolve(
  options: LineageOptions,
  caller: string,
  reference: string,
): Effect.Effect<string, LineageFailure> {
  return Effect.map(options.port.childrenOf(caller), (children) => {
    const named = childIdOf(options, caller, reference)
    return children.includes(named) ? named : reference
  })
}

/** The conversation and all its descendants, each parent before its children. */
export function subtree(
  port: LineagePort,
  conversationId: string,
): Effect.Effect<string[], LineageFailure> {
  return Effect.gen(function* () {
    const found = [conversationId]
    for (let i = 0; i < found.length; i++) {
      const children = yield* port.childrenOf(found[i] as string)
      for (const child of children) if (!found.includes(child)) found.push(child)
    }
    return found
  })
}

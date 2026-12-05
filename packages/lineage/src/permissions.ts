// The lineage rules as a permissions port in front of the application's own.

import { Effect } from 'effect'

import {
  AdapterCrashed,
  type PermissionRequest,
  PermissionsFailed,
  type PermissionsFailure,
  type PermissionsPort,
} from '@workers-intelligence-commons/harness'

import type { LineageFailure } from './port.ts'
import {
  CREATE_CHILD,
  decideLineage,
  isLineageTool,
  type LineageDecision,
  parseCall,
  rootOf,
} from './rules.ts'
import { LINEAGE_META } from './tools.ts'
import { type LineageOptions, placeOf, resolve } from './tree.ts'

export type LineagePermissionsOptions = LineageOptions & {
  /** Answers every call the lineage rules do not deny, lineage tools included. */
  otherwise: PermissionsPort
}

/** Recorded as who decided when the lineage rules deny a call. */
export const LINEAGE_DECIDER = 'lineage'

const toPermissionsFailure = (failure: LineageFailure): PermissionsFailure =>
  failure._tag === 'LineageFailed'
    ? new PermissionsFailed({ message: failure.message })
    : new AdapterCrashed({ port: 'permissions', cause: failure.cause })

function lineageDecision(
  options: LineageOptions,
  request: PermissionRequest & { tool: Parameters<typeof decideLineage>[0] },
): Effect.Effect<LineageDecision, LineageFailure> {
  return Effect.gen(function* () {
    const call = parseCall(request.tool, request.input)
    if ('error' in call) return { answer: 'deny', reason: call.error } as const
    const caller = yield* placeOf(options.port, request.conversationId)
    const budgetLeft = yield* options.port.budgetLeft(rootOf(caller))
    if (call.tool === CREATE_CHILD) return decideLineage(call.tool, { caller, budgetLeft })
    const targetId = yield* resolve(options, request.conversationId, call.conversation)
    const target = yield* placeOf(options.port, targetId)
    return decideLineage(call.tool, { caller, target, budgetLeft })
  })
}

/**
 * A permissions port that applies the lineage rules to the lineage tools, known by their name and
 * `LINEAGE_META`, and hands every call they
 * do not deny to `otherwise`. The lineage rules only restrict: `otherwise` must still allow the
 * lineage tools, for example with a rule on `LINEAGE_META`.
 */
export function lineagePermissions(options: LineagePermissionsOptions): PermissionsPort {
  return {
    check: (request) => {
      const tool = request.tool
      if (!isLineageTool(tool) || request.meta['source'] !== LINEAGE_META.source) {
        return options.otherwise.check(request)
      }
      return lineageDecision(options, { ...request, tool }).pipe(
        Effect.mapError(toPermissionsFailure),
        Effect.flatMap((decision) =>
          decision.answer === 'deny'
            ? Effect.succeed({
                answer: 'deny' as const,
                reason: decision.reason,
                decidedBy: LINEAGE_DECIDER,
              })
            : options.otherwise.check(request),
        ),
      )
    },
  }
}

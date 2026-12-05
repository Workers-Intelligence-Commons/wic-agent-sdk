import { Effect, Result } from 'effect'

import { ToolFailed, type ToolFailure } from './failures.ts'
import { listedTools, type ToolsPort } from './ports.ts'
import type { ToolSpec } from './tools.ts'

/**
 * One tools port over several, such as the application's own tools, MCP servers and skills. The
 * list keeps the order of the ports; when two ports list the same name, the first one serves it.
 * A port whose listing fails is left out and named among the failures of a partial list; when
 * every port fails, the list fails with the first failure.
 */
export function combineTools(...ports: readonly ToolsPort[]): ToolsPort {
  return {
    list: (conversationId) =>
      Effect.gen(function* () {
        const listed: ToolSpec[] = []
        const failures: ToolFailure[] = []
        let answered = false
        for (const port of ports) {
          const result = yield* Effect.result(port.list(conversationId))
          if (Result.isSuccess(result)) {
            answered = true
            const listing = result.success
            listed.push(...listedTools(listing))
            if ('failures' in listing) failures.push(...listing.failures)
          } else failures.push(result.failure)
        }
        const [first] = failures
        if (!answered && first) return yield* Effect.fail(first)
        const seen = new Set<string>()
        const tools = listed.filter((spec) => !seen.has(spec.name) && Boolean(seen.add(spec.name)))
        return failures.length > 0 ? { tools, failures } : tools
      }),
    // A port whose listing fails is skipped, so that it does not stop the calls the other ports
    // serve; when no other port names the tool, its failure is the call's.
    run: (request) =>
      Effect.gen(function* () {
        let failure: ToolFailure | undefined
        for (const port of ports) {
          const listed = yield* Effect.result(port.list(request.conversationId))
          if (Result.isFailure(listed)) {
            failure ??= listed.failure
            continue
          }
          if (listedTools(listed.success).some((s) => s.name === request.tool)) {
            return yield* port.run(request)
          }
        }
        return yield* Effect.fail(
          failure ?? new ToolFailed({ message: `No tool named ${request.tool}.` }),
        )
      }),
  }
}

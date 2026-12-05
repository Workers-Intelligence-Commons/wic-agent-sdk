import { Effect, Result } from 'effect'

import { ToolFailed, type ToolFailure } from './failures.ts'
import type { ToolsPort } from './ports.ts'

/**
 * One tools port over several, such as the application's own tools, MCP servers and skills. The
 * list keeps the order of the ports; when two ports list the same name, the first one serves it.
 */
export function combineTools(...ports: readonly ToolsPort[]): ToolsPort {
  const lists = (conversationId: string) =>
    Effect.forEach(ports, (port) => port.list(conversationId))
  return {
    list: (conversationId) =>
      Effect.map(lists(conversationId), (all) => {
        const seen = new Set<string>()
        return all.flat().filter((spec) => !seen.has(spec.name) && Boolean(seen.add(spec.name)))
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
          if (listed.success.some((s) => s.name === request.tool)) return yield* port.run(request)
        }
        return yield* Effect.fail(
          failure ?? new ToolFailed({ message: `No tool named ${request.tool}.` }),
        )
      }),
  }
}

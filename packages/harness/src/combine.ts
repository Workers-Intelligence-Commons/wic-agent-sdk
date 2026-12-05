import { Effect } from 'effect'

import { ToolFailed } from './failures.ts'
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
    run: (request) =>
      Effect.gen(function* () {
        const all = yield* lists(request.conversationId)
        const index = all.findIndex((specs) => specs.some((s) => s.name === request.tool))
        const port = ports[index]
        if (!port)
          return yield* Effect.fail(new ToolFailed({ message: `No tool named ${request.tool}.` }))
        return yield* port.run(request)
      }),
  }
}

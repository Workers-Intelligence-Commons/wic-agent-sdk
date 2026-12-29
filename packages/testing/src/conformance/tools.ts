// What every tools port must hold: a well-formed list, and a well-formed run of a call the port's
// author chooses.

import {
  type CallMode,
  listedTools,
  type Part,
  type ToolsPort,
} from '@workers-intelligence-commons/harness'

import { outcome } from './run.ts'
import { check, checkEqual, type ConformanceSuite } from './suite.ts'

export type ToolsConformanceSetup = {
  tools: ToolsPort
  /** A call to one listed tool that the port can run in this test. */
  call: { tool: string; input: unknown; mode?: CallMode }
  conversationId?: string
}

const MODES: readonly CallMode[] = ['awaited', 'background']

function validPart(part: Part): boolean {
  if (part.type === 'text') return typeof part.text === 'string'
  return (
    part.type === 'file' &&
    typeof part.uri === 'string' &&
    typeof part.mediaType === 'string' &&
    typeof part.sha256 === 'string'
  )
}

export function toolsConformance(
  name: string,
  make: () => ToolsConformanceSetup | Promise<ToolsConformanceSetup>,
): ConformanceSuite {
  return {
    name: `tools conformance: ${name}`,
    cases: [
      {
        name: 'lists tools with a unique name, a description, a schema and their modes',
        run: async () => {
          const setup = await make()
          const listed = await outcome(setup.tools.list(setup.conversationId ?? 'c1'))
          check(listed.ok, `the list failed: ${JSON.stringify(listed)}`)
          const names = listedTools(listed.value).map((t) => t.name)
          checkEqual(new Set(names).size, names.length, 'tool names are unique')
          for (const spec of listedTools(listed.value)) {
            check(spec.name.length > 0, 'a tool has a name')
            check(typeof spec.description === 'string', `${spec.name} has a description`)
            check(
              typeof spec.inputSchema === 'boolean' ||
                (typeof spec.inputSchema === 'object' && spec.inputSchema !== null),
              `${spec.name} has a JSON schema`,
            )
            check(
              spec.modes.length > 0 && spec.modes.every((m) => MODES.includes(m)),
              `${spec.name} declares how it can be called: ${JSON.stringify(spec.modes)}`,
            )
          }
        },
      },
      {
        name: 'runs a listed tool and returns its output, says it is running, or asks',
        run: async () => {
          const setup = await make()
          const conversationId = setup.conversationId ?? 'c1'
          const listed = await outcome(setup.tools.list(conversationId))
          check(listed.ok, `the list failed: ${JSON.stringify(listed)}`)
          const spec = listedTools(listed.value).find((t) => t.name === setup.call.tool)
          check(spec !== undefined, `${setup.call.tool} is listed`)
          const ran = await outcome(
            setup.tools.run({
              conversationId,
              callId: 'k1',
              tool: setup.call.tool,
              input: setup.call.input,
              mode: setup.call.mode ?? spec.modes[0],
              at: '2026-01-01T00:00:01.000Z',
            }),
          )
          check(ran.ok, `the run failed: ${JSON.stringify(ran)}`)
          const run = ran.value
          if (run.type === 'done') {
            check(
              run.output.every(validPart),
              `the output is made of parts: ${JSON.stringify(run)}`,
            )
            if (run.display !== undefined) {
              // The journal keeps the display, so it must come back from JSON unchanged.
              checkEqual(
                JSON.parse(JSON.stringify(run.display)),
                run.display,
                'the display is JSON',
              )
            }
          } else if (run.type === 'question') {
            check(
              run.question !== undefined,
              `a question says what it asks: ${JSON.stringify(run)}`,
            )
          } else {
            checkEqual(run, { type: 'running' }, 'a run is done, running or asking')
          }
        },
      },
    ],
  }
}

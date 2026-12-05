// Fake tools: specs and a tools port whose runs a test scripts.

import {
  type ToolRequest,
  type ToolRun,
  type ToolSpec,
  type ToolsPort,
  toolsFromPromise,
} from '@workers-intelligence-commons/harness'

/** Repeats the `text` of its input. */
export const echoTool: ToolSpec = {
  name: 'echo',
  description: 'Repeats its input.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  modes: ['awaited'],
  annotations: { readOnlyHint: true },
}

/** A long job that runs in the background only: its outcome arrives later as an input. */
export const jobTool: ToolSpec = {
  name: 'job',
  description: 'Starts a long job.',
  inputSchema: { type: 'object', properties: {} },
  modes: ['background'],
}

/** A tool the model may call either way. */
export const eitherTool: ToolSpec = {
  name: 'either',
  description: 'Looks something up, awaited or in the background.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  modes: ['awaited', 'background'],
}

export type FakeTool = {
  spec: ToolSpec
  /**
   * What a call returns. Rejecting with a `ToolFailed` reports a known failure; any other throw
   * becomes `AdapterCrashed`. Without it, `echo` repeats its text, a background call returns
   * `running`, and any other call returns `ok`.
   */
  run?: (request: ToolRequest) => ToolRun | Promise<ToolRun>
}

/** A tools port over fake tools. `runs` keeps every request that reached a tool, in order. */
export function fakeTools(
  tools: readonly FakeTool[] = [{ spec: echoTool }, { spec: jobTool }, { spec: eitherTool }],
): ToolsPort & { runs: ToolRequest[] } {
  const runs: ToolRequest[] = []
  const port = toolsFromPromise({
    list: () => tools.map((t) => t.spec),
    run: async (request) => {
      runs.push(request)
      const tool = tools.find((t) => t.spec.name === request.tool)
      if (tool?.run) return tool.run(request)
      return defaultRun(request)
    },
  })
  return { ...port, runs }
}

function defaultRun(request: ToolRequest): ToolRun {
  if (request.mode === 'background') return { type: 'running' }
  const input = request.input as { text?: unknown } | null
  const text = request.tool === echoTool.name ? String(input?.text ?? '') : 'ok'
  return { type: 'done', output: [{ type: 'text', text }] }
}

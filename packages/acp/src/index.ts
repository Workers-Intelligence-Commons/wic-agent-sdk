// Exposes any harness, in this process or behind a remote hub, as an ACP agent that an editor
// launches. This entry point uses only web-standard APIs; `./node` connects the agent to standard
// input and output.

export type { AcpAgentOptions, AcpSessions, EditorInfo } from './agent.ts'
export { acpAgent, capabilitiesOf, EDITOR_DECIDER } from './agent.ts'
export type {
  EditorCall,
  EditorCapabilities,
  EditorOperation,
  EditorRoutes,
} from './editor-tools.ts'
export {
  editorOffers,
  editorToolsPort,
  NO_EDITOR_CAPABILITIES,
  readEditorCall,
} from './editor-tools.ts'
export { toParts } from './updates.ts'

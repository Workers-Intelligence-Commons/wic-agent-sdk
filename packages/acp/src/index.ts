// Exposes any harness as an ACP agent that an editor launches. This entry point uses only
// web-standard APIs; `./node` connects the agent to standard input and output.

export type { AcpAgentOptions } from './agent.ts'
export { acpAgent, capabilitiesOf, EDITOR_DECIDER } from './agent.ts'
export type { EditorCall, EditorCapabilities } from './editor-tools.ts'
export {
  editorTools,
  editorToolSpecs,
  isEditorTool,
  NO_EDITOR_CAPABILITIES,
  READ_TEXT_FILE_TOOL,
  readEditorCall,
  readTextFileSpec,
  RUN_COMMAND_TOOL,
  runCommandSpec,
  WRITE_TEXT_FILE_TOOL,
  writeTextFileSpec,
} from './editor-tools.ts'
export { toParts } from './updates.ts'

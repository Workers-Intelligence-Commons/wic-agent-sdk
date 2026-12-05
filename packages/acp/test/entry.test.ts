import { expect, test } from 'bun:test'

test('the entry point exports the agent and the routing to the editor', async () => {
  const module = await import('@workers-intelligence-commons/acp')
  for (const name of ['acpAgent', 'capabilitiesOf', 'editorToolsPort', 'editorOffers']) {
    expect(module).toHaveProperty(name)
  }
})

test('the node entry point exports the standard input and output transport', async () => {
  const module = await import('@workers-intelligence-commons/acp/node')
  expect(module).toHaveProperty('serveStdio')
})

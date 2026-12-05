import { expect, test } from 'bun:test'

test('the entry point loads', async () => {
  expect(await import('@workers-intelligence-commons/acp')).toBeDefined()
})

test('the node entry point loads', async () => {
  expect(await import('@workers-intelligence-commons/acp/node')).toBeDefined()
})

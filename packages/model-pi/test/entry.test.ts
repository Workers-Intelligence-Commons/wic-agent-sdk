import { expect, test } from 'bun:test'

test('the entry point exports the pi-ai adapter', async () => {
  expect(await import('@workers-intelligence-commons/model-pi')).toHaveProperty('piModel')
})

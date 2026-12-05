import { expect, test } from 'bun:test'

test('the entry point loads', async () => {
  expect(await import('@workers-intelligence-commons/question-tools')).toBeDefined()
})

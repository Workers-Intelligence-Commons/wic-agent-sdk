import { expect, test } from 'bun:test'

test('the entry point exports the Open Responses adapter', async () => {
  expect(await import('@workers-intelligence-commons/model-compat')).toHaveProperty(
    'openResponsesModel',
  )
})

import { expect, test } from 'bun:test'

test('the entry point exports the lineage tools, rules and port wrapper', async () => {
  const module = await import('@workers-intelligence-commons/lineage')
  for (const name of [
    'lineageTools',
    'lineagePermissions',
    'decideLineage',
    'lineageFromPromise',
  ]) {
    expect(module).toHaveProperty(name)
  }
})

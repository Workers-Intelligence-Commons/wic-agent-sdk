import { expect, test } from 'bun:test'

const entries: Record<string, string[]> = {
  '': ['scriptedModel', 'fakeTools', 'fakePermissions', 'journalConformance', 'runSuite'],
  '/lorem': ['loremModel'],
}

for (const [entry, names] of Object.entries(entries)) {
  test(`the entry point .${entry} exports ${names.join(', ')}`, async () => {
    const module = (await import(`@workers-intelligence-commons/testing${entry}`)) as object
    for (const name of names) expect(module).toHaveProperty(name)
  })
}

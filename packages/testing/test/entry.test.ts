import { expect, test } from 'bun:test'

for (const entry of ['', '/lorem']) {
  test(`the entry point .${entry} loads`, async () => {
    expect(await import(`@workers-intelligence-commons/testing${entry}`)).toBeDefined()
  })
}

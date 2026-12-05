import { expect, test } from 'bun:test'

const entries = ['', '/mcp', '/mcp/node', '/skills', '/permissions', '/codecs']

for (const entry of entries) {
  test(`the entry point .${entry} loads`, async () => {
    expect(await import(`@workers-intelligence-commons/harness${entry}`)).toBeDefined()
  })
}

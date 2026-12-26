import { expect, test } from 'bun:test'

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const entries: Record<string, string[]> = {
  '': ['createHarness', 'replay', 'journalViolations', 'memoryJournal', 'reachedTool'],
  '/mcp': ['connectMcp'],
  '/mcp/node': ['stdioServer'],
  '/skills': ['skillsKit'],
  '/script': ['isolateScripts'],
  '/script/node': ['processScripts'],
  '/script/node/child': ['serveScript'],
  '/permissions': ['rulesPermissions', 'decidePermission'],
}

for (const [entry, names] of Object.entries(entries)) {
  test(`the entry point .${entry} exports ${names.join(', ')}`, async () => {
    const module = (await import(`@workers-intelligence-commons/harness${entry}`)) as object
    for (const name of names) expect(module).toHaveProperty(name)
  })
}

/** The files a module loads through relative imports, itself included. */
function loaded(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen
  seen.add(file)
  const source = readFileSync(file, 'utf8')
  for (const [, path] of source.matchAll(/from '(\.{1,2}\/[^']+)'/g)) {
    loaded(join(dirname(file), path as string), seen)
  }
  return seen
}

test('the root entry point loads no other part of the harness', () => {
  const src = join(import.meta.dir, '../src')
  const parts = [...loaded(join(src, 'index.ts'))].map((f) => f.slice(src.length + 1))
  expect(parts.filter((f) => f.includes('/'))).toEqual([])
})

// The engine's suite, in this isolate and in processes of Bun and of Node.

import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import type { ScriptMode } from '../../src/ports.ts'
import type { ScriptJob } from '../../src/script-job.ts'
import { isolateScripts } from '../../src/script/index.ts'
import { processScripts } from '../../src/script/node.ts'
import { ENGINE_VERSION } from '../../src/script/vm.ts'
import { engineCases, job } from './engine-suite.ts'
import { ordinaryCases } from './ordinary.ts'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const wasm = await readFile(fileURLToPath(import.meta.resolve('quickjs-wasi/quickjs.wasm')))

const engines: Record<string, { mode: ScriptMode; holds: string[] }> = {
  'in this isolate': {
    mode: isolateScripts({ wasm: await WebAssembly.compile(wasm), now: () => performance.now() }),
    holds: ['clock'],
  },
  // As in a Worker, whose clock stands still while it computes.
  'in this isolate, without a clock': {
    mode: isolateScripts({ wasm: await WebAssembly.compile(wasm) }),
    holds: [],
  },
  'in a process of Bun': { mode: processScripts(), holds: ['clock', 'process'] },
  'in a process of Node': {
    mode: processScripts({
      child: { command: 'node', args: [at('../../src/script/child/node.ts')] },
    }),
    holds: ['clock', 'process'],
  },
}

const runIn = (mode: ScriptMode) => (of: ScriptJob) => Effect.runPromise(mode.engine.run(of))

for (const [name, { mode, holds }] of Object.entries(engines)) {
  describe(`the script engine ${name}`, () => {
    for (const c of [...engineCases, ...ordinaryCases]) {
      if (c.needs && !holds.includes(c.needs)) continue
      test(c.name, () => c.run(runIn(mode)), 30_000)
    }
  })
}

test('the version the images name is that of the installed engine', async () => {
  const { version } = (await import('quickjs-wasi/package.json')) as { version: string }
  expect(ENGINE_VERSION).toBe(version)
})

test('the process has none of the variables of the application', async () => {
  process.env['WIC_TEST_SECRET'] = 'x'
  // It ends without an answer, and the failure gives the code it ended with.
  const code = 'process.exit(Object.keys(process.env).includes("WIC_TEST_SECRET") ? 9 : 7)'
  const mode = processScripts({ child: { command: 'node', args: ['-e', code] } })
  const failure = await Effect.runPromise(Effect.flip(mode.engine.run(job('return 1'))))
  delete process.env['WIC_TEST_SECRET']
  expect(failure.toString()).toContain('ended without an answer (7)')
})

test('the process has the variables its program needs to start', async () => {
  const code = 'process.exit(process.env.WIC_TEST_NEEDED === "x" ? 9 : 7)'
  const child = { command: 'node', args: ['-e', code], env: { WIC_TEST_NEEDED: 'x' } }
  const failure = await Effect.runPromise(
    Effect.flip(processScripts({ child }).engine.run(job('return 1'))),
  )
  expect(failure.toString()).toContain('ended without an answer (9)')
})

test('the process ends by itself when the application is killed', async () => {
  const code = `
    import { Effect } from 'effect'
    import { processScripts } from '${at('../../src/script/node.ts')}'
    import { job } from '${at('./engine-suite.ts')}'
    const script = 'const s = "a".repeat(3e6), a = s + "b", b = s + "c";' + 'a < b;'.repeat(5e4)
    void Effect.runPromise(processScripts().engine.run(job(script)))`
  // The application leads a group of its own, which its child stays in.
  const app = Bun.spawn(['setsid', process.execPath, '-e', code], {
    cwd: at('.'),
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const members = async () =>
    (await Bun.$`pgrep -g ${app.pid}`.nothrow().text()).split('\n').filter((l) => l !== '')
  try {
    while ((await members()).length < 2) await Bun.sleep(20)
    await Bun.sleep(500)
    app.kill('SIGKILL')
    await app.exited
    expect(await members()).toHaveLength(1)
    while ((await members()).length > 0) await Bun.sleep(100)
  } finally {
    for (const pid of await members()) process.kill(Number(pid), 'SIGKILL')
  }
}, 15_000)

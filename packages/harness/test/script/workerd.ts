// Runs the engine's suite in Cloudflare's local runtime. That runtime comes with Miniflare 5, which
// is no dependency of this repository, so the program takes the folder of an installed `miniflare`:
//   bun packages/harness/test/script/workerd.ts <folder of miniflare>

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ScriptJob } from '../../src/script-job.ts'
import { messageReader, readMessage, writeJob } from '../../src/script/frames.ts'
import { runScriptJob } from '../../src/script/vm.ts'
import { engineCases, finish, job, type RunJob } from './engine-suite.ts'
import { ordinaryCases } from './ordinary.ts'

type Runtime = { ready: Promise<URL>; dispose: () => Promise<void> }

const folder = process.argv[2]
if (folder === undefined) throw new Error('give the folder where miniflare is installed')
const { Miniflare } = createRequire(import.meta.url)(resolve(folder)) as {
  Miniflare: new (options: object) => Runtime
}

const built = await Bun.build({
  entrypoints: [join(import.meta.dir, 'worker.ts')],
  target: 'browser',
  plugins: [
    {
      name: 'wasm-as-module',
      setup(build) {
        build.onResolve({ filter: /\.wasm$/ }, () => ({ path: './quickjs.wasm', external: true }))
      },
    },
  ],
})
const [main] = built.outputs
if (!main) throw new Error('the Worker was not built')
const wasm = await readFile(fileURLToPath(import.meta.resolve('quickjs-wasi/quickjs.wasm')))

const runtime = new Miniflare({
  workers: [
    {
      config: {
        name: 'scripts',
        compatibilityDate: '2026-01-01',
        manifest: {
          mainModule: 'worker.js',
          modules: {
            'worker.js': { type: 'esm', contents: await main.text() },
            'quickjs.wasm': { type: 'wasm', contents: wasm },
          },
        },
      },
    },
  ],
})
const url = await runtime.ready

const inWorker: RunJob = async (of: ScriptJob) => {
  const response = await fetch(url, {
    method: 'POST',
    body: writeJob(new Uint8Array(0), of).slice().buffer,
  })
  if (!response.ok) throw new Error(`the Worker failed: ${await response.text()}`)
  const read = messageReader(Number.POSITIVE_INFINITY)
  const [message] = read(new Uint8Array(await response.arrayBuffer()))
  const step = readMessage(message as Uint8Array)
  if (step.type === 'started' || step.type === 'crashed') throw new Error('not a step')
  return step
}
const module = await WebAssembly.compile(wasm)
const here: RunJob = (of) => runScriptJob(module, of)

/** Runs in one place, then in the other, so that each image is read where it was not made. */
const inTurn = (): RunJob => {
  let n = 0
  return (of) => (n++ % 2 === 0 ? inWorker : here)(of)
}

let failures = 0
async function check(name: string, run: () => Promise<void>) {
  const start = performance.now()
  try {
    await run()
    console.log(`ok   ${name} (${Math.round(performance.now() - start)} ms)`)
  } catch (error) {
    failures++
    console.log(`FAIL ${name}\n${String(error)}`)
  }
}

for (const c of [...engineCases, ...ordinaryCases])
  if (!c.needs) await check(c.name, () => c.run(inWorker))
await check(
  'an image made in a Worker goes on in this process, and the other way round',
  async () => {
    const script =
      'const r = []; for (let i = 0; i < 4; i++) { r.push(await functions.f({ i }), Math.random()) } return r'
    const one = await finish(here, job(script), () => 'x', 'image')
    const both = await finish(inTurn(), job(script), () => 'x', 'image')
    if (one.type !== 'done' || JSON.stringify(one) !== JSON.stringify(both)) {
      throw new Error(`${JSON.stringify(one)}\n${JSON.stringify(both)}`)
    }
  },
)
await runtime.dispose()
console.log(failures === 0 ? 'all passed' : `${failures} failed`)
process.exit(failures === 0 ? 0 : 1)

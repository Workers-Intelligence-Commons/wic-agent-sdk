// What the process that runs one script does: it reads the job and the engine on its input, writes
// the step on its output, and ends. It knows nothing else of the application.

import { Worker } from 'node:worker_threads'

import { messageReader, readJob, writeMessage, type ChildMessage } from '../frames.ts'
import { runScriptJob } from '../vm.ts'

/** Past the time after which the application kills this process, when it is still there to do so. */
const WATCH_GRACE_MS = 5_000

/** Kills this process at its limit from a second thread, since a script can hold the first one. */
const watch = (ms: number) =>
  new Worker(`setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${Math.ceil(ms)})`, {
    eval: true,
  }).unref()

const send = (message: ChildMessage) =>
  new Promise<void>((resolve, reject) => {
    process.stdout.write(writeMessage(message), (error) => (error ? reject(error) : resolve()))
  })

/**
 * Runs the job that comes on the standard input, then ends the process. An application that ships
 * as one program calls it, before anything else, when it is started with the arguments that it gave
 * to `processScripts`.
 */
export async function serveScript(): Promise<never> {
  // The harness wrote this message, and it is the only one.
  const read = messageReader(Number.POSITIVE_INFINITY)
  try {
    for await (const chunk of process.stdin) {
      const [message] = read(chunk as Uint8Array)
      if (!message) continue
      const { wasm, job } = readJob(message)
      watch(job.limits.computeMs + WATCH_GRACE_MS)
      const module = await WebAssembly.compile(wasm.slice())
      await send({ type: 'started' })
      await send(await runScriptJob(module, job, { now: () => performance.now(), killed: true }))
      break
    }
  } catch (error) {
    await send({ type: 'crashed', message: String(error) }).catch(() => {})
  }
  process.exit()
}

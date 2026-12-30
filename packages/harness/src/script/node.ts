// The script mode on Node and Bun, each run of a script in a process of its own: the process has
// none of the application's environment, and it is killed when its time is over, whatever it does.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { parse } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'

import { ScriptsFailed } from '../failures.ts'
import type { ScriptMode } from '../ports.ts'
import type { ScriptJob, ScriptStep } from '../script-job.ts'
import { type ChildMessage, messageReader, readMessage, writeJob } from './frames.ts'
import { scriptMode, type ScriptOptions } from './index.ts'

export type ScriptChild = {
  command: string
  args: readonly string[]
  env?: Readonly<Record<string, string>>
}

export type ProcessScriptOptions = ScriptOptions & {
  /**
   * The program that calls `serveScript`, from `./script/node/child`, for an application that is bundled or compiled. By
   * default, the runtime of the application runs the file of this package. The program receives no
   * variable of the environment but those of `env`, for what it needs to start, such as
   * `ELECTRON_RUN_AS_NODE` for the program of an Electron application.
   */
  child?: ScriptChild
  /**
   * The file `quickjs.wasm` of the package `quickjs-wasi`, for an application that is bundled or
   * compiled. By default, it is read from the installed package.
   */
  wasm?: Uint8Array
}

/** Time a process has to start, and to end after the time of its script. */
const START_MS = 15_000
const GRACE_MS = 2_000

function installedChild(): ScriptChild {
  const file = fileURLToPath(new URL('./child/node.ts', import.meta.url))
  // In a compiled application, the runtime is the application, which would start again.
  if (!existsSync(file)) {
    throw new Error(
      'This application is bundled or compiled: give processScripts the options `child` and `wasm`.',
    )
  }
  return {
    command: process.execPath,
    args: [
      // Bun would otherwise read the `.env` of the folder it starts in.
      ...(process.versions['bun'] === undefined ? [] : ['--no-env-file']),
      file,
    ],
  }
}

const installedWasm = () =>
  readFile(fileURLToPath(import.meta.resolve('quickjs-wasi/quickjs.wasm')))

/** Characters of JSON take at most this many bytes, for the largest message a process may send. */
const BYTES_PER_CHAR = 6
const messageLimit = ({ limits }: ScriptJob) =>
  // An image is a copy of the engine's memory, at most a few times what a script may use of it.
  16 * 1024 * 1024 +
  4 * limits.memoryBytes +
  BYTES_PER_CHAR * (limits.resultChars + (limits.inputsChars + limits.calls * 1_000))

const failure = (message: string) => new ScriptsFailed({ message })

/** Whether what a process sent is a step the harness can follow. */
const isStep = (message: ChildMessage): message is ScriptStep =>
  message.type === 'done' ||
  (message.type === 'failed' && typeof message.message === 'string') ||
  (message.type === 'waiting' &&
    Array.isArray(message.calls) &&
    message.calls.every((c) => typeof c.name === 'string'))

function runInProcess(
  child: ScriptChild,
  wasm: Uint8Array,
  job: ScriptJob,
  signal: AbortSignal,
): Promise<ScriptStep> {
  const { promise, resolve, reject } = Promise.withResolvers<ScriptStep>()
  const running = spawn(child.command, [...child.args], {
    env: { ...child.env },
    // Not the application's folder, nor one where another user could leave a file for the runtime.
    cwd: parse(process.cwd()).root,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  let timer = setTimeout(() => reject(failure('the process did not start in time')), START_MS)
  const stop = () => reject(failure('the script was stopped'))
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()

  const read = messageReader(messageLimit(job))
  running.stdout.on('data', (chunk: Uint8Array) => {
    try {
      for (const bytes of read(chunk)) {
        const message = readMessage(bytes)
        if (message.type === 'crashed') reject(failure(`the engine stopped: ${message.message}`))
        else if (message.type !== 'started') {
          if (!isStep(message)) throw new Error('not a step')
          resolve(message)
        } else {
          clearTimeout(timer)
          timer = setTimeout(() => {
            resolve({
              type: 'failed',
              reason: 'time',
              message: `The script computed for more than ${job.limits.computeMs} ms and was stopped. One of its steps was very long, such as a search in a very long text.`,
            })
          }, job.limits.computeMs + GRACE_MS)
        }
      }
    } catch (error) {
      reject(failure(`the process answered something else: ${String(error)}`))
    }
  })
  running.on('error', (error) => reject(failure(`the process did not start: ${error.message}`)))
  running.on('close', (code, by) =>
    reject(failure(`the process ended without an answer (${by ?? code})`)),
  )
  // A process that ended does not read its job; its end says what there is to say.
  running.stdin.on('error', () => {})
  running.stdin.end(writeJob(wasm, job))

  return promise.finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    running.kill('SIGKILL')
  })
}

/** The script mode, its engine in a process of its own for each run. */
export function processScripts(options: ProcessScriptOptions = {}): ScriptMode {
  const child = options.child ?? installedChild()
  let wasm: Uint8Array | undefined
  return scriptMode(
    {
      run: (job) =>
        Effect.tryPromise({
          try: async (signal) => {
            wasm ??= options.wasm ?? (await installedWasm())
            return runInProcess(child, wasm, job, signal)
          },
          catch: (cause) =>
            cause instanceof ScriptsFailed ? cause : new ScriptsFailed({ message: String(cause) }),
        }),
    },
    options,
  )
}

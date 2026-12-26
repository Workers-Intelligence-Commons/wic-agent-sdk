// The script mode with its engine in the application's own isolate, for a browser or any other
// place without processes. `./script/workers` and `./script/node` fit Cloudflare Workers and Node or
// Bun.

import { Effect } from 'effect'

import { ScriptsFailed } from '../failures.ts'
import { type ScriptImagesAdapter, scriptImagesFromPromise } from '../harness.ts'
import type { ScriptEnginePort, ScriptMode } from '../ports.ts'
import { runScriptJob } from './vm.ts'

export type ScriptOptions = {
  /**
   * Where the images of waiting scripts are kept. Without it, a script that waited runs again from
   * its start, with the results already recorded.
   */
  images?: ScriptImagesAdapter
}

export type IsolateScriptOptions = ScriptOptions & {
  /** The file `quickjs.wasm` of the package `quickjs-wasi`, compiled. */
  wasm: WebAssembly.Module
  /**
   * A clock in milliseconds, such as `Date.now`, to stop a script on time. Without it, the amount of
   * work alone is limited. Both are looked at after a fixed number of steps, so a script whose steps
   * are long, such as searches in a long text, can compute for many times its limit, or for minutes
   * in a single step. Only a process ends it on time.
   */
  now?: () => number
}

/** The script mode over an engine, with the application's place for images. */
export const scriptMode = (engine: ScriptEnginePort, options: ScriptOptions): ScriptMode => ({
  engine,
  ...(options.images ? { images: scriptImagesFromPromise(options.images) } : {}),
})

/** The script mode, its engine in the isolate that calls it. */
export const isolateScripts = (options: IsolateScriptOptions): ScriptMode =>
  scriptMode(
    {
      run: (job) =>
        Effect.tryPromise({
          try: () => runScriptJob(options.wasm, job, options.now),
          catch: (cause) => new ScriptsFailed({ message: `the engine stopped: ${String(cause)}` }),
        }),
    },
    options,
  )

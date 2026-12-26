// The script mode on Cloudflare Workers, which compile WebAssembly only when they are deployed: the
// bundler of a Worker, such as Wrangler, takes the engine from this import.

// An application reads these sources, and its own project may not declare such an import.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./wasm.d.ts" />
import wasm from 'quickjs-wasi/quickjs.wasm'

import type { ScriptMode } from '../ports.ts'
import { isolateScripts, type ScriptOptions } from './index.ts'

/**
 * The script mode, its engine in the Worker that calls it. A Worker's clock stands still while it
 * computes, so the engine limits the amount of work. Set a limit on processor time for the Worker:
 * it alone ends a loop of operators, or of a few functions of the language, on large data, with the request it belongs to.
 */
export const workersScripts = (options: ScriptOptions = {}): ScriptMode =>
  isolateScripts({ ...options, wasm })

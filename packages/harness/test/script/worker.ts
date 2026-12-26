// A Worker that runs one job of the engine for each request, for `workerd.ts`.

import { Effect } from 'effect'

import { readJob, writeMessage } from '../../src/script/frames.ts'
import { workersScripts } from '../../src/script/workers.ts'

const { engine } = workersScripts()

export default {
  async fetch(request: Request): Promise<Response> {
    // Without the length that the frame starts with, as the reader of a stream would give it.
    const { job } = readJob(new Uint8Array(await request.arrayBuffer()).subarray(4))
    return new Response(writeMessage(await Effect.runPromise(engine.run(job))).slice().buffer)
  },
}

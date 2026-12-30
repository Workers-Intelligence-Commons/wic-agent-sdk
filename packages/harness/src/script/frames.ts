// The messages between the harness and the process that runs one script: a length on four bytes,
// then JSON, then bytes that JSON would make larger. The harness writes one message with the job
// and the engine, and reads two: one when the script is about to start, then the step.

import type { ScriptJob, ScriptStep } from '../script-job.ts'

export type ChildMessage = { type: 'started' } | ScriptStep | { type: 'crashed'; message: string }

const encoder = new TextEncoder()

function frame(head: unknown, ...blobs: readonly Uint8Array[]): Uint8Array {
  const json = encoder.encode(JSON.stringify({ head, sizes: blobs.map((b) => b.length) }))
  const size = blobs.reduce((sum, b) => sum + b.length, json.length)
  const out = new Uint8Array(8 + size)
  const view = new DataView(out.buffer)
  view.setUint32(0, size)
  view.setUint32(4, json.length)
  let at = 8
  for (const part of [json, ...blobs]) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function unframe(bytes: Uint8Array): { head: unknown; blobs: Uint8Array[] } {
  const json = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
  const text = new TextDecoder().decode(bytes.subarray(4, 4 + json))
  const { head, sizes } = JSON.parse(text) as { head: unknown; sizes: number[] }
  let at = 4 + json
  const blobs = sizes.map((size) => {
    const blob = bytes.slice(at, at + size)
    at += size
    return blob
  })
  return { head, blobs }
}

export function writeJob(wasm: Uint8Array, { image, ...job }: ScriptJob): Uint8Array {
  const received = image?.received
  return frame({ job, received }, wasm, ...(image ? [image.bytes] : []))
}

export function readJob(bytes: Uint8Array): { wasm: Uint8Array; job: ScriptJob } {
  const { head, blobs } = unframe(bytes)
  const { job, received } = head as { job: ScriptJob; received?: number }
  const [wasm, image] = blobs
  if (!wasm) throw new Error('the job came without the engine')
  return {
    wasm,
    job: image && received !== undefined ? { ...job, image: { bytes: image, received } } : job,
  }
}

export function writeMessage(message: ChildMessage): Uint8Array {
  if (message.type !== 'waiting' || !message.image) return frame(message)
  const { image, ...rest } = message
  return frame(rest, image)
}

export function readMessage(bytes: Uint8Array): ChildMessage {
  const { head, blobs } = unframe(bytes)
  const message = head as ChildMessage
  return message.type === 'waiting' && blobs[0] ? { ...message, image: blobs[0] } : message
}

/**
 * Cuts what a stream gives into the bytes of each message. It throws on a message longer than
 * `most`, before it holds that much.
 */
export function messageReader(most: number): (chunk: Uint8Array) => Uint8Array[] {
  let chunks: Uint8Array[] = []
  let held = 0
  const joined = () => {
    if (chunks.length === 1) return chunks[0] as Uint8Array
    const all = new Uint8Array(held)
    let at = 0
    for (const chunk of chunks) {
      all.set(chunk, at)
      at += chunk.length
    }
    chunks = [all]
    return all
  }
  const drop = (length: number) => {
    const rest = joined().subarray(length)
    chunks = [rest]
    held = rest.length
  }
  let size: number | undefined
  return (chunk) => {
    const out: Uint8Array[] = []
    chunks.push(chunk)
    held += chunk.length
    while (true) {
      if (size === undefined) {
        if (held < 4) return out
        const start = joined()
        size = new DataView(start.buffer, start.byteOffset, start.byteLength).getUint32(0)
        if (size > most) throw new Error(`a message of ${size} bytes is too long`)
        drop(4)
      }
      const whole = size + 4
      if (held < whole) return out
      out.push(joined().slice(0, whole))
      drop(whole)
      size = undefined
    }
  }
}

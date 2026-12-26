// One run of a script in QuickJS: from its start or from an image, with the answers it has, until
// it ends or waits for others. Nothing of the script reaches the host but strings, and the host
// runs no code of the script while it reads them.

import { EvalFlags, Intrinsics, JSException, type JSValueHandle, QuickJS } from 'quickjs-wasi'

import { canonicalJson, sha256 } from '../ids.ts'
import type { ScriptAnswer, ScriptEnd, ScriptJob, ScriptStep } from '../script-job.ts'
import { METER, METER_FILE } from './meter.ts'
import { PRELUDE, PRELUDE_FILE, SCRIPT_FILE } from './prelude.ts'

/** The version of `quickjs-wasi`: an image is a copy of the memory of that very build. */
export const ENGINE_VERSION = '3.11.0'

/** Names what an image depends on besides its script; an image made under another name is not used. */
const engineName = (pays: boolean) => {
  const bytes = sha256(new TextEncoder().encode(PRELUDE + METER))
  const prelude = Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('')
  return `quickjs-wasi/${ENGINE_VERSION}/image-4/${pays ? 'pays' : 'free'}/${prelude}`
}

/**
 * What differs from one run to the other is left out: garbage collection, which `WeakRef` shows,
 * and the time spent, which `performance` shows.
 */
const INTRINSICS = (Intrinsics.ALL & ~Intrinsics.WEAK_REF & ~Intrinsics.PERFORMANCE) >>> 0

/**
 * The engine asks whether to go on once it has taken a number of steps, such as a turn of a loop or
 * a call, that it keeps in its own memory and that `quickjs-wasi` does not let anyone choose. This
 * is where that number is, counted from the start of its context, and its first value. It holds for
 * the pinned version alone, so a new engine is checked before it runs a script.
 */
const STEPS_LEFT_AT = 292
const FIRST_STEPS = 10_000
/**
 * With a clock, a few steps between two looks at it. Without one, only the count matters, and in a
 * process that is killed, a late look costs nothing.
 */
const STEPS_WITH_CLOCK = 32
const STEPS_OTHERWISE = 1_000

/**
 * What a step and a small job, such as the end of an `await`, cost where no clock runs, as in a
 * Worker, whose clock stands still while it computes. Most steps are shorter, so the limit comes
 * early for a plain loop rather than late for a loop that calls functions.
 */
const NS_PER_STEP = 40
const NS_PER_JOB = 2_000
/** How much later than the clock the count ends a script, in case the clock does not run. */
const COUNT_AFTER_CLOCK = 10

/**
 * A big number written in the source, or what looks like one inside a text. Operators on big numbers
 * can last for seconds, and without this and what the meter removes, a script cannot make any.
 */
const BIG_NUMBER = /(?<![\p{ID_Continue}$])(0[xob][\da-f_]+|\d[\d_]*)n(?![\p{ID_Continue}$])/giu

const wrapped = (script: string) => `(async (functions) => {\n${script}\n})`

const MAX_NAME = 256
/** Whoever stores or reads the data later walks it by recursion, on a stack the harness does not know. */
const MAX_DEPTH = 200
/** Rejected promises whose message is kept; the script ends with the first one. */
const MAX_UNHANDLED = 20
const MAX_MESSAGE = 2_000

type Failed = Extract<ScriptStep, { type: 'failed' }>

/** The start of a text, without the lone half of a surrogate pair that a cut can leave. */
const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '')}…` : text

const failed = (reason: ScriptEnd, message: string): Failed => ({
  type: 'failed',
  reason,
  message: cut(message, MAX_MESSAGE),
})

/** Where in the script a stack trace starts, as ` (line 3, column 5)`; the first line is ours. */
function placeOf(stack: string | undefined, script: string): string {
  const found = /\bscript:(\d+):(\d+)/u.exec(stack ?? '')
  const line = Number(found?.[1]) - 1
  if (!found || line < 1) return ''
  // An error at the very end is found on our own last line.
  const last = script.split('\n').length
  return line > last ? ` (at the end, line ${last})` : ` (line ${line}, column ${found[2]})`
}

type Header = {
  engine: string
  /** What the script had used, by the clock and by the count of its steps. */
  usedMs: number
  countedNs: number
  /** Characters of the inputs of its calls. */
  sent: number
  /** Where the engine's memory holds the functions of the prelude. */
  deliver: number
  describe: number
  /** Promises rejected with nobody to handle them, by identity, each with its message. */
  unhandled: [number, string][]
  /** What the script returned, when it only waits for calls it did not await. */
  returned?: { value: unknown }
}

async function pipe(bytes: Uint8Array, through: CompressionStream | DecompressionStream) {
  // The Blob copies the bytes, whichever kind of buffer they are in.
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(through)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function packImage(header: Header, memory: Uint8Array): Promise<Uint8Array> {
  const packed = await pipe(memory, new CompressionStream('gzip'))
  const head = new TextEncoder().encode(JSON.stringify(header))
  const out = new Uint8Array(4 + head.length + packed.length)
  new DataView(out.buffer).setUint32(0, head.length)
  out.set(head, 4)
  out.set(packed, 4 + head.length)
  return out
}

function readHeader(
  image: Uint8Array,
  engine: string,
): { header: Header; packed: Uint8Array } | undefined {
  try {
    const length = new DataView(image.buffer, image.byteOffset, image.byteLength).getUint32(0)
    const header = JSON.parse(new TextDecoder().decode(image.subarray(4, 4 + length))) as Header
    if (header.engine !== engine) return undefined
    return { header, packed: image.subarray(4 + length) }
  } catch {
    return undefined
  }
}

/** Whether brackets nest within the limit, brackets inside strings left out. */
function nestsWithin(json: string, most: number): boolean {
  let depth = 0
  let quoted = false
  for (let i = 0; i < json.length; i++) {
    const c = json[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === '[' || c === '{') {
      if (++depth > most) return false
    } else if (c === ']' || c === '}') depth--
  }
  return true
}

const parsed = (json: string): { value: unknown } | undefined => {
  try {
    if (!nestsWithin(json, MAX_DEPTH)) return undefined
    return { value: JSON.parse(json) as unknown }
  } catch {
    return undefined
  }
}

export type RunOptions = {
  /**
   * A clock in milliseconds, for the limit on the time the script computes; without it, only the
   * amount of work is limited.
   */
  now?: () => number
  /**
   * Whether what runs the engine is killed once the script is late. Then no step has to end by
   * itself, and the script runs at the speed of the engine alone.
   */
  killed?: boolean
}

/** One engine, from its creation to its end. */
class Run {
  readonly #job: ScriptJob
  readonly #now: (() => number) | undefined
  /** Whether the engine's own functions are paid for; not where a process can be killed. */
  readonly #pays: boolean
  readonly #steps: number
  /** When the current stretch of the script started; the engine's own start is not its time. */
  #runningSince: number | undefined
  #vm!: QuickJS
  #deliver!: JSValueHandle
  #describe!: JSValueHandle
  #clock: number
  #usedMs = 0
  #countedNs = 0
  #late = false
  /** The engine itself broke, and answers nothing more. */
  #broken = false
  /** The script is late because of a step that was not made. */
  #refused = false
  /** Calls the script has made since its start, and the characters of their inputs. */
  #made = 0
  #sent = 0
  readonly #calls: { name: string; input: unknown }[] = []
  #failure: Failed | undefined
  /** What the script returned; it is done only once its last call is answered too. */
  #returned: { value: unknown } | undefined
  readonly #unhandled = new Map<number, string>()
  #newlyUnhandled: { identity: number; reason: JSValueHandle }[] = []

  constructor(job: ScriptJob, { now, killed = false }: RunOptions) {
    this.#job = job
    this.#now = now
    this.#pays = !killed
    this.#steps = now && !killed ? STEPS_WITH_CLOCK : STEPS_OTHERWISE
    this.#clock = job.startedAt
  }

  #options(wasm: WebAssembly.Module) {
    return {
      wasm,
      memoryLimit: this.#job.limits.memoryBytes,
      interruptHandler: () => {
        this.#countedNs += this.#steps * NS_PER_STEP
        const stops = this.#failure !== undefined || this.#isLate()
        // Nothing of the script goes on after this, and reading where it was takes a few steps too.
        this.#setSteps(stops ? STEPS_OTHERWISE : this.#steps)
        return stops
      },
      onUnhandledRejection: (promise: JSValueHandle, reason: JSValueHandle, handled: boolean) => {
        const { identity } = promise
        if (!handled) this.#newlyUnhandled.push({ identity, reason: reason.dup() })
        else {
          this.#unhandled.delete(identity)
          this.#newlyUnhandled = this.#newlyUnhandled.filter((r) => r.identity !== identity)
        }
      },
      // The computer's own time zone is none of the script's business.
      timezoneOffset: 0,
      wasi: (memory: WebAssembly.Memory) => ({
        clock_time_get: (_clock: number, _precision: bigint, result: number) => {
          new DataView(memory.buffer).setBigUint64(result, BigInt(this.#clock) * 1_000_000n, true)
          return 0
        },
        random_get: (start: number, length: number) => {
          new Uint8Array(memory.buffer, start, length).fill(0)
          return 0
        },
        fd_write: () => 8,
      }),
    }
  }

  #stepsLeft(): Int32Array {
    const { exports } = this.#vm as unknown as {
      exports: { memory: WebAssembly.Memory; qjs_get_context_ptr: () => number }
    }
    return new Int32Array(exports.memory.buffer, exports.qjs_get_context_ptr() + STEPS_LEFT_AT, 1)
  }

  /** Says after how many steps the engine asks again whether to go on. */
  #setSteps(steps: number) {
    if (!this.#broken) this.#stepsLeft()[0] = steps
  }

  #spentMs() {
    const since = this.#runningSince
    return this.#usedMs + (since === undefined || !this.#now ? 0 : this.#now() - since)
  }

  #isLate(): boolean {
    const { computeMs } = this.#job.limits
    const most = computeMs * 1e6 * (this.#now ? COUNT_AFTER_CLOCK : 1)
    this.#late ||= this.#spentMs() > computeMs || this.#countedNs > most
    return this.#late
  }

  /**
   * Takes the cost of a long step, and ends the script when it is too much. A clock tells the time
   * better than a price, so with one, only a step that alone is longer than the limit is refused.
   */
  #charge = (cost?: JSValueHandle): JSValueHandle => {
    const ns = cost?.isNumber ? cost.toNumber() : 0
    if (ns > 0) this.#countedNs += ns
    this.#refused ||= !this.#late && ns / 1e6 > this.#job.limits.computeMs
    this.#late ||= this.#now !== undefined && this.#refused
    if (this.#failure || this.#isLate()) {
      this.#setSteps(1)
      throw new Error('The script has no time left.')
    }
    return this.#vm.undefined
  }

  /** Ends the script; the first reason stays. The engine stops at its next step. */
  #fail(reason: ScriptEnd, message: string) {
    this.#failure ??= failed(reason, message)
    this.#setSteps(1)
  }

  /** What the prelude calls. The script can reach these too, so nothing they get is trusted. */
  #ask = (nameHandle?: JSValueHandle, inputHandle?: JSValueHandle): JSValueHandle => {
    const { calls, limits } = this.#job
    if (this.#failure) throw new Error('The script has ended.')
    if (!nameHandle?.isString || !inputHandle?.isString) throw new TypeError('Not a call.')
    const name = nameHandle.toString()
    const json = inputHandle.toString()
    const index = this.#made
    const stop = (reason: ScriptEnd, message: string): never => {
      this.#fail(reason, message)
      throw new Error(message)
    }
    const shown = cut(name, MAX_NAME)
    if (name.length > MAX_NAME) stop('input', `There is no function named ${shown}.`)
    if (json.length > limits.inputChars) {
      stop(
        'input',
        `The input of ${shown} holds ${json.length} characters, and a call may hold ${limits.inputChars}. Send less.`,
      )
    }
    this.#sent += json.length
    if (this.#sent > limits.inputsChars) {
      stop(
        'input',
        `The inputs of the calls hold more than ${limits.inputsChars} characters together. Send less, or use several scripts.`,
      )
    }
    const input = parsed(json)
    if (!input)
      return stop(
        'not_data',
        `The input of ${shown} is not JSON, or nests deeper than ${MAX_DEPTH} levels.`,
      )
    const recorded = calls[index]
    if (recorded) {
      if (recorded.name !== name || canonicalJson(recorded.input) !== canonicalJson(input.value)) {
        stop(
          'changed',
          `The script was run again from its start, and its call number ${index + 1} was not the same: it had called ${recorded.name}, and now called ${shown} or gave another input. It was stopped so that no call is made twice.`,
        )
      }
    } else {
      if (index >= limits.calls) {
        stop('calls', `The script made more than ${limits.calls} calls. Make fewer.`)
      }
      this.#calls.push({ name, input: input.value })
    }
    this.#made++
    return this.#vm.newNumber(index)
  }

  #ended = (kind?: JSValueHandle, value?: JSValueHandle, stack?: JSValueHandle): JSValueHandle => {
    const { undefined: nothing } = this.#vm
    if (this.#failure || !kind?.isString || !value?.isString || !stack?.isString) return nothing
    const { script, limits } = this.#job
    const said = value.toString()
    switch (kind.toString()) {
      case 'done': {
        if (said.length > limits.resultChars) {
          this.#fail(
            'result',
            `The script returned ${said.length} characters, and it may return ${limits.resultChars}. Return only what you need.`,
          )
          break
        }
        const data = said === '' ? { value: undefined } : parsed(said)
        if (data) this.#returned ??= data
        else
          this.#fail(
            'not_data',
            `What the script returned is not JSON, or nests deeper than ${MAX_DEPTH} levels.`,
          )
        break
      }
      case 'not_data':
        this.#fail('not_data', `What the script returned is not plain data: ${said}.`)
        break
      default:
        this.#fail('error', `The script failed: ${said}${placeOf(stack.toString(), script)}`)
    }
    return nothing
  }

  #timed<A>(work: () => A): A {
    this.#runningSince = this.#now?.()
    try {
      return work()
    } finally {
      this.#usedMs = this.#spentMs()
      this.#runningSince = undefined
    }
  }

  /** Runs `work`, then every job it leads to, and turns what stops the engine into an end. */
  #drive(work: () => void) {
    if (this.#failure) return
    try {
      this.#timed(() => {
        work()
        while (this.#vm.hasPendingJob()) {
          this.#countedNs += NS_PER_JOB
          if (this.#failure || this.#isLate()) break
          this.#vm.executePendingJob()
        }
        this.#readUnhandled()
      })
    } catch (error) {
      this.#stoppedBy(error)
    }
    if (this.#late) this.#stoppedBy(undefined)
  }

  #stoppedBy(error: unknown) {
    const { script, limits } = this.#job
    const { message, stack } = (error ?? {}) as { message?: string; stack?: string }
    const place = placeOf(stack, script)
    // This version of the engine can break when it is stopped inside functions within functions.
    this.#broken ||= error instanceof WebAssembly.RuntimeError
    if (this.#late) {
      this.#fail(
        'time',
        // The engine knows the last call of the function that runs, or only where that function starts.
        `The script ${this.#refused ? 'asked for a step that would compute' : 'computed'} for more than ${limits.computeMs} ms and was stopped${place.replace('(', '(near ')}. Do less work in it, or split it.`,
      )
    } else if (error instanceof RangeError) {
      // The host ran out of stack before the engine did, on data nested very deep.
      this.#fail('error', `The script failed: its data is nested too deep.`)
    } else if (error instanceof WebAssembly.RuntimeError) {
      this.#fail('error', `The engine could not go on with this script: ${error.message}.`)
    } else if (!(error instanceof JSException) && !/malloc/u.test(message ?? '')) throw error
    else if (message && !/memory|malloc/u.test(message)) {
      // A script can close its own function and throw outside it.
      this.#fail('error', `The script failed: ${message}${place}`)
    } else {
      const megabytes = Math.floor(limits.memoryBytes / (1024 * 1024))
      this.#fail(
        'memory',
        `The script used more than ${megabytes} MB of memory and was stopped${place}. Keep less data at once.`,
      )
    }
  }

  /** Learns what the promises rejected without a handler said. */
  #readUnhandled() {
    const found = this.#newlyUnhandled
    this.#newlyUnhandled = []
    for (const { identity, reason } of found) {
      if (this.#unhandled.size >= MAX_UNHANDLED) {
        this.#unhandled.set(identity, 'one of many')
        reason.dispose()
        continue
      }
      this.#vm.withScope(() => {
        const pair = this.#vm.callFunction(this.#describe, this.#vm.undefined, reason)
        const place = placeOf(pair.getProp('1').toString(), this.#job.script)
        this.#unhandled.set(identity, cut(pair.getProp('0').toString(), MAX_MESSAGE) + place)
      })
      reason.dispose()
    }
  }

  /** Whether the engine reads the source, without running it. */
  #parses(script: string): boolean {
    try {
      const flags = EvalFlags.STRICT | EvalFlags.COMPILE_ONLY
      this.#timed(() => this.#vm.evalCode(wrapped(script), SCRIPT_FILE, flags)).dispose()
      return true
    } catch {
      return false
    }
  }

  /**
   * Whether the source has a big number outside a text, a comment or a pattern. The engine tells
   * them apart: `5 5` in the place of `5n` is fine inside one of these, and an error anywhere else.
   */
  #hasBigNumber(): boolean {
    const { script } = this.#job
    const without = script.replace(BIG_NUMBER, '$1 5')
    return without !== script && !this.#parses(without) && this.#parses(script)
  }

  async #create(wasm: WebAssembly.Module) {
    const vm = await QuickJS.create({ ...this.#options(wasm), intrinsics: INTRINSICS })
    this.#vm = vm
    const seed = new DataView(sha256(new TextEncoder().encode(this.#job.seed)).buffer)
    const words = [0, 4, 8, 12].map((at) => vm.newNumber(seed.getUint32(at) | 0))
    const prelude = vm.callFunction(
      vm.evalCode(PRELUDE, PRELUDE_FILE),
      vm.undefined,
      vm.newFunction('ask', this.#ask),
      vm.newFunction('end', this.#ended),
      ...words,
    )
    this.#deliver = prelude.getProp('deliver')
    this.#describe = prelude.getProp('describe')
    const start = prelude.getProp('start')
    // The count starts with the first code that runs.
    const steps = this.#stepsLeft()[0] ?? 0
    if (steps < 1 || steps > FIRST_STEPS) {
      throw new Error('this version of the script engine does not keep its count of steps here')
    }
    vm.callFunction(
      vm.evalCode(METER, METER_FILE),
      vm.undefined,
      this.#pays ? vm.newFunction('charge', this.#charge) : vm.undefined,
    ).dispose()
    if (this.#hasBigNumber()) {
      return this.#fail('error', 'A script has no big numbers, such as 5n. Write plain numbers.')
    }
    let body: JSValueHandle
    try {
      // A script that closes its own function already runs here.
      body = this.#timed(() =>
        vm.evalCode(wrapped(this.#job.script), SCRIPT_FILE, EvalFlags.STRICT),
      )
    } catch (error) {
      const { name, message, stack } = error as Error
      if (name === 'SyntaxError') {
        const place = placeOf(stack, this.#job.script)
        this.#fail('error', `The script does not parse: ${message}${place}`)
      } else this.#stoppedBy(error)
      return
    }
    if (!body.isFunction) return this.#fail('error', 'The script does not parse: a } is misplaced.')
    this.#drive(() => vm.callFunction(start, vm.undefined, body).dispose())
  }

  /** Starts from an image; false when it cannot, and then nothing of the script has run. */
  async #restore(wasm: WebAssembly.Module, image: Uint8Array): Promise<boolean> {
    const read = readHeader(image, engineName(this.#pays))
    if (!read) return false
    const { header } = read
    try {
      const memory = await pipe(read.packed, new DecompressionStream('gzip'))
      const vm = await QuickJS.restore(QuickJS.deserializeSnapshot(memory), this.#options(wasm))
      vm.registerHostCallback('ask', this.#ask)
      vm.registerHostCallback('end', this.#ended)
      if (this.#pays) vm.registerHostCallback('charge', this.#charge)
      this.#deliver = vm.importHandle(header.deliver)
      this.#describe = vm.importHandle(header.describe)
      this.#vm = vm
    } catch {
      return false
    }
    this.#usedMs = header.usedMs
    this.#countedNs = header.countedNs
    this.#sent = header.sent
    for (const [identity, message] of header.unhandled) this.#unhandled.set(identity, message)
    this.#returned = header.returned && { value: header.returned.value }
    this.#made = this.#job.calls.length
    return true
  }

  #answer({ call, at, ok, value }: ScriptAnswer) {
    if (this.#failure) return
    if (call >= this.#made) return this.#missing()
    const vm = this.#vm
    this.#clock = Math.max(this.#clock, at)
    this.#drive(() => {
      const result = ok ? vm.true : vm.false
      // Freed at once, so that they do not stay in the image. A scope would also free the reasons of
      // the promises that this call rejects, which are read later.
      const args = [vm.newNumber(call), vm.newString(value)] as const
      vm.callFunction(this.#deliver, vm.undefined, args[0], result, args[1]).dispose()
      for (const arg of args) arg.dispose()
    })
  }

  #missing() {
    const recorded = this.#job.calls[this.#made]
    this.#fail(
      'changed',
      `The script was run again from its start, and did not make its call number ${this.#made + 1} again, to ${recorded?.name}. It was stopped.`,
    )
  }

  async #image(): Promise<Uint8Array> {
    const vm = this.#vm
    const header: Header = {
      engine: engineName(this.#pays),
      usedMs: this.#usedMs,
      countedNs: this.#countedNs,
      sent: this.#sent,
      deliver: vm.exportHandle(this.#deliver),
      describe: vm.exportHandle(this.#describe),
      unhandled: [...this.#unhandled],
      ...(this.#returned ? { returned: this.#returned } : {}),
    }
    return packImage(header, vm.snapshotBytes())
  }

  async run(wasm: WebAssembly.Module): Promise<ScriptStep> {
    const { image, answers, calls } = this.#job
    const restored = image !== undefined && (await this.#restore(wasm, image.bytes))
    if (restored) {
      const last = answers[image.received - 1]
      this.#clock = Math.max(this.#clock, last?.at ?? 0)
    } else await this.#create(wasm)
    for (const answer of restored ? answers.slice(image.received) : answers) this.#answer(answer)
    if (!this.#failure && this.#made < calls.length) this.#missing()

    if (this.#failure) return this.#failure
    // The calls the script did not wait for are made too, and only then is it done.
    if (answers.length < calls.length + this.#calls.length) {
      return { type: 'waiting', calls: this.#calls, image: await this.#image() }
    }
    if (!this.#returned) {
      return failed(
        'stuck',
        'The script waits for a promise that nothing will settle: only the functions can be waited for.',
      )
    }
    const [lost] = this.#unhandled.values()
    if (lost !== undefined) {
      return failed('error', `The script did not await a promise, which failed: ${lost}`)
    }
    return { type: 'done', value: this.#returned.value }
  }

  dispose() {
    this.#vm?.dispose()
  }
}

/** Runs a job, from its start or from its image, until it ends or waits. */
export async function runScriptJob(
  wasm: WebAssembly.Module,
  job: ScriptJob,
  options: RunOptions = {},
): Promise<ScriptStep> {
  const run = new Run(job, options)
  try {
    return await run.run(wasm)
  } finally {
    run.dispose()
  }
}

// What the engine of the script mode must hold wherever it runs, attacks included. The cases use no
// test runner, so that the same ones run in a Worker.

import { DEFAULT_SCRIPT_LIMITS, type ScriptJob, type ScriptStep } from '../../src/script-job.ts'

export type RunJob = (job: ScriptJob) => Promise<ScriptStep>
export type EngineCase = {
  name: string
  run: (engine: RunJob) => Promise<void>
  /** What it takes to end this one in time; without it, the case would hold the engine for long. */
  needs?: 'clock' | 'process'
}

export const START = Date.parse('2026-01-01T00:00:00.000Z')

export const job = (script: string, more: Partial<ScriptJob> = {}): ScriptJob => ({
  script,
  startedAt: START,
  seed: 'seed',
  calls: [],
  answers: [],
  ...more,
  limits: { ...DEFAULT_SCRIPT_LIMITS, computeMs: 400, ...more.limits },
})
const limits = (l: Partial<ScriptJob['limits']>) => ({
  limits: { ...DEFAULT_SCRIPT_LIMITS, computeMs: 400, ...l },
})

export function equal(actual: unknown, expected: unknown) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)]
  if (a !== e) throw new Error(`expected ${e}\nreceived ${a?.slice(0, 2_000)}`)
}

/** A step without its image, whose bytes no case compares. */
const shown = (step: ScriptStep) =>
  step.type === 'waiting' ? { type: step.type, calls: step.calls } : step

async function value(engine: RunJob, script: string, more?: Partial<ScriptJob>) {
  const step = await engine(job(script, more))
  if (step.type !== 'done') throw new Error(`not done: ${JSON.stringify(shown(step))}`)
  return step.value
}

async function fails(
  engine: RunJob,
  of: ScriptJob,
  reason: Extract<ScriptStep, { type: 'failed' }>['reason'],
  message: RegExp,
) {
  const step = await engine(of)
  if (step.type !== 'failed' || step.reason !== reason || !message.test(step.message)) {
    throw new Error(`expected ${reason} ${message}\nreceived ${JSON.stringify(shown(step))}`)
  }
}

/** Answers every call as it comes with `answer`, going on from each image or from the start. */
export async function finish(
  engine: RunJob,
  first: ScriptJob,
  answer: (name: string, input: unknown, n: number) => string,
  from: 'image' | 'start',
): Promise<ScriptStep> {
  let current = first
  for (let guard = 0; guard < 200; guard++) {
    const step = await engine(current)
    if (step.type !== 'waiting') return step
    const calls = [...current.calls, ...step.calls]
    const answers = [
      ...current.answers,
      ...step.calls.map((c, i) => {
        const call = current.calls.length + i
        const at = START + (call + 1) * 60_000
        return { call, at, ok: true, value: answer(c.name, c.input, call) }
      }),
    ]
    const { image: _, ...rest } = current
    current = { ...rest, calls, answers }
    if (from === 'image') {
      if (!step.image) throw new Error('a waiting script gave no image')
      current.image = { bytes: step.image, received: answers.length - step.calls.length }
    }
  }
  throw new Error('the script never ended')
}

const stops = (name: string, script: string, more: Partial<ScriptJob> = {}): EngineCase => ({
  name: `stops ${name}`,
  run: async (engine) => {
    const step = await engine(job(script, more))
    if (step.type !== 'failed') throw new Error(`not stopped: ${JSON.stringify(shown(step))}`)
  },
})

/** Scripts made of steps that are each long, or that never end. */
const LONG_STEPS: Record<string, string> = {
  'reading and writing small JSON': 'for (;;) JSON.parse(JSON.stringify({ a: 1, b: [1, 2] }))',
  'reading large JSON': 'const s = JSON.stringify(Array(4e4).fill(1)); for (;;) JSON.parse(s)',
  'a long search': 'return "a".repeat(1e5).includes("a".repeat(5e4) + "b")',
  'searches from the end': 'const s = "a".repeat(1e6); for (;;) s.lastIndexOf("b")',
  'searches from the start':
    'const s = "a".repeat(3e6); let i = 0; for (;;) s.includes("b" + (i++ % 7))',
  'changes of case': 'const s = "a".repeat(1e6); for (;;) s.toUpperCase()',
  'changes of form': 'const s = "é".repeat(3e5); for (;;) s.normalize("NFD")',
  'sorts without a function':
    'const a = Array.from({ length: 5e4 }, () => Math.random()); for (;;) a.toSorted()',
  'a sort of one long text many times':
    'const s = "a".repeat(1e6); return Array.from({ length: 1e5 }, (_, i) => i % 2 ? s : s + "").sort().length',
  'a search for a long text in an array':
    'const s = "a".repeat(1e6), t = s + ""; return Array(1e5).fill(s + "b").includes(t + "c")',
  'searches in an array': 'const a = Array(2e5).fill(0); for (;;) a.includes(1)',
  'an object that says it is very long': 'return [].reverse.call({ length: 2 ** 53 - 1 })',
  'a proxy that lies about its length':
    'return new Proxy([], { get: (t, k) => (k === "length" ? 2 ** 53 - 1 : t[k]) }).indexOf(1)',
  'an array with nothing in it': 'const a = []; a.length = 2 ** 32 - 1; a.forEach(() => {})',
  'a set filled from such an array':
    'const a = []; a.length = 2 ** 32 - 1; return new Set(a[Symbol.iterator]()).size',
  'arrays that hold each other': `let a = []
    for (let i = 0; i < 6; i++) a = Array(1000).fill(a)
    return a.flat(Infinity).length`,
  'the writing of an array reached by many ways': `let a = []
    for (let i = 0; i < 3; i++) a = Array(1000).fill(a)
    return JSON.stringify(a).length`,
  'bytes read from long texts':
    'const s = "1".repeat(1e6); return new Uint8Array(Array.from({ length: 1e5 }, () => s)).length',
  'a pattern of a long text': 'return "a".repeat(1e6).search("a".repeat(5e5) + "b")',
  'numbers read from a long text': 'const s = "1".repeat(1e6); for (;;) Number(s)',
}
/** The same with operators alone, which only a clock ends in time. */
const LONG_OPERATORS: Record<string, string> = {
  'comparisons of long texts':
    'const s = "a".repeat(1e6), a = s + "b", b = s + "c"; for (;;) a < b',
  'copies of an array': 'const a = Array(1e5).fill(0); for (;;) [...a]',
  'copies of an object':
    'const o = Object.fromEntries(Array.from({ length: 3e4 }, (_, i) => ["k" + i, i])); for (;;) ({ ...o })',
}
/** Far above the limit of these scripts, for a busy computer, and far below what they took. */
const SOON_MS = 5_000

const endsSoon = (name: string, script: string): EngineCase => ({
  name: `ends in time ${name}`,
  run: async (engine) => {
    const start = performance.now()
    const step = await engine(job(script, limits({ computeMs: 200 })))
    const took = performance.now() - start
    if (step.type !== 'failed') throw new Error(`not stopped: ${JSON.stringify(shown(step))}`)
    if (took > SOON_MS) throw new Error(`it held the engine for ${Math.round(took)} ms`)
  },
})

const nameDone = (name: string) => `${name} done`

const RESUMED = `
  const seen = [Math.random(), Date.now()]
  const first = await functions.first({ n: 1 })
  seen.push(first, Math.random(), new Date().toISOString())
  const [a, b] = await Promise.all([functions.second({ n: 2 }), functions.third({ n: 3 })])
  seen.push(a, b, Math.random(), Date.now(), new Date(2026, 0, 1).getTimezoneOffset())
  return seen`

export const engineCases: readonly EngineCase[] = [
  {
    name: 'gives back plain data, and undefined when nothing is returned',
    run: async (engine) => {
      equal(await value(engine, 'return { a: [1, "é\\u0000", null, true], b: { c: 1.5 } }'), {
        a: [1, 'é\u0000', null, true],
        b: { c: 1.5 },
      })
      equal((await value(engine, '1 + 1')) === undefined, true)
    },
  },
  {
    name: 'waits for its calls, and goes on with their answers',
    run: async (engine) => {
      const script = 'const x = await functions["mail-search"]({ q: "a" }); return x + "!"'
      const calls = [{ name: 'mail-search', input: { q: 'a' } }]
      equal(shown(await engine(job(script))), { type: 'waiting', calls })
      const answers = [{ call: 0, at: START + 1, ok: true, value: 'found' }]
      equal(await value(engine, script, { calls, answers }), 'found!')
    },
  },
  {
    name: 'throws in the script what a refused call says, where the call was made',
    run: async (engine) => {
      const calls = [{ name: 'send', input: {} }]
      const answers = [{ call: 0, at: START, ok: false, value: 'Permission denied: no.' }]
      const caught = 'try { await functions.send() } catch (e) { return e.message }'
      equal(await value(engine, caught, { calls, answers }), 'Permission denied: no.')
      const script = 'const go = async () => {\n  return await functions.send()\n}\nawait go()'
      await fails(
        engine,
        job(script, { calls, answers }),
        'error',
        /^The script failed: Permission denied: no\. \(line 2, column \d+\)$/u,
      )
    },
  },
  {
    name: 'is done only once the calls it did not await are answered, and says when one failed',
    run: async (engine) => {
      const script = 'functions.log({}); return 1'
      const calls = [{ name: 'log', input: {} }]
      const first = await engine(job(script))
      equal(shown(first), { type: 'waiting', calls })
      const image = first.type === 'waiting' ? first.image : undefined
      for (const kept of [{}, image ? { image: { bytes: image, received: 0 } } : {}]) {
        const ok = { calls, answers: [{ call: 0, at: START, ok: true, value: '' }], ...kept }
        equal(await value(engine, script, ok), 1)
        const lost = { calls, answers: [{ call: 0, at: START, ok: false, value: 'down' }], ...kept }
        await fails(engine, job(script, lost), 'error', /did not await.*down \(line 1/u)
      }
    },
  },
  {
    name: 'a call that fails before the script awaits it can still be caught',
    run: async (engine) => {
      const script = `const a = functions.a(), b = functions.b(); await a
        try { await b } catch (e) { return e.message }`
      const calls = ['a', 'b'].map((name) => ({ name, input: {} }))
      const step = await engine(job(script))
      if (step.type !== 'waiting' || !step.image) throw new Error('no image')
      const late = { call: 1, at: START, ok: false, value: 'late' }
      const second = await engine(
        job(script, { calls, answers: [late], image: { bytes: step.image, received: 0 } }),
      )
      if (second.type !== 'waiting' || !second.image) throw new Error('no second image')
      const answers = [late, { call: 0, at: START, ok: true, value: '' }]
      const image = { bytes: second.image, received: 1 }
      equal(await value(engine, script, { calls, answers, image }), 'late')
    },
  },
  {
    name: 'says where a script throws or does not parse',
    run: async (engine) => {
      await fails(
        engine,
        job('const a = 1\nnull.x'),
        'error',
        /TypeError: .*\(line 2, column \d+\)/u,
      )
      await fails(engine, job('const a = 1\nlet b = ;'), 'error', /does not parse.*\(line 2,/u)
      await fails(engine, job('if (true) {'), 'error', /does not parse/u)
      await fails(engine, job('missing()'), 'error', /missing is not defined \(line 1,/u)
      await fails(engine, job('throw { toJSON() {} }'), 'error', /undefined/u)
      await fails(engine, job('throw { code: 7 }'), 'error', /\{"code":7\}/u)
    },
  },
  {
    name: 'refuses what is not JSON, and names a forgotten await',
    run: async (engine) => {
      await fails(
        engine,
        job('return { mail: functions.mail() }'),
        'not_data',
        /"mail" is a promise/u,
      )
      await fails(engine, job('return Symbol()'), 'not_data', /./u)
      await fails(engine, job('const a = {}; a.a = a; return a'), 'not_data', /./u)
      await fails(engine, job('return () => 1'), 'not_data', /function is not JSON/u)
      await fails(
        engine,
        job(
          'await functions.f(Object.create({ get a() {} }, { b: { enumerable: true, get() { throw 1 } } }))',
        ),
        'error',
        /./u,
      )
      await fails(engine, job('await functions.f(1, 2)'), 'error', /takes one object/u)
    },
  },
  {
    name: 'says that a script waits for nothing',
    run: async (engine) => {
      await fails(engine, job('await new Promise(() => {})'), 'stuck', /nothing will settle/u)
    },
  },
  {
    name: 'gives the same clock, random numbers and result from an image and from the start',
    run: async (engine) => {
      const fromImage = await finish(engine, job(RESUMED), nameDone, 'image')
      const fromStart = await finish(engine, job(RESUMED), nameDone, 'start')
      equal(fromStart, fromImage)
      if (fromStart.type !== 'done') throw new Error(JSON.stringify(fromStart))
      // These very values: a script that waits while the engine is updated must find them again.
      equal(fromStart.value, [
        0.4983507691017065,
        START,
        'first done',
        0.6679056257526761,
        '2026-01-01T00:01:00.000Z',
        'second done',
        'third done',
        0.6315967147006925,
        START + 180_000,
        0,
      ])
      const other = await finish(engine, job(RESUMED, { seed: 'other' }), nameDone, 'start')
      if (JSON.stringify(other) === JSON.stringify(fromStart)) throw new Error('the seed is unused')
    },
  },
  {
    name: 'starts again from the script when the image is damaged or from another engine',
    run: async (engine) => {
      const script = 'const r = Math.random(); await functions.f(); return [r, Math.random()]'
      const step = await engine(job(script))
      if (step.type !== 'waiting' || !step.image) throw new Error('no image')
      const calls = step.calls
      const answers = [{ call: 0, at: START, ok: true, value: '' }]
      const expected = await value(engine, script, { calls, answers })
      const text = new TextDecoder('latin1').decode(step.image.subarray(0, 200))
      const version = text.indexOf('quickjs-wasi/') + 'quickjs-wasi/'.length
      const otherEngine = step.image.slice()
      otherEngine[version] = 0x39
      const images = [new Uint8Array(0), step.image.slice(0, 1000), otherEngine]
      for (const bytes of images) {
        const image = { bytes, received: 0 }
        equal(await value(engine, script, { calls, answers, image }), expected)
      }
    },
  },
  {
    name: 'stops a script that does not make the recorded calls again',
    run: async (engine) => {
      const answers = [{ call: 0, at: START, ok: true, value: '' }]
      const again = (script: string, name: string, input: unknown) =>
        fails(engine, job(script, { calls: [{ name, input }], answers }), 'changed', /again/u)
      await again('await functions.b()', 'a', {})
      await again('await functions.a({ n: 2 })', 'a', { n: 1 })
      await again('return 1', 'a', {})
      // The order of the keys is not a difference: a store may change it.
      equal(
        await value(engine, 'return await functions.a({ x: 1, y: 2 })', {
          calls: [{ name: 'a', input: { y: 2, x: 1 } }],
          answers,
        }),
        '',
      )
    },
  },
  {
    name: 'gives a script the language and its functions, and nothing of the host',
    run: async (engine) => {
      const script = `
        const found = []
        const root = (() => globalThis)()
        for (const name of ['process', 'Bun', 'Deno', 'require', 'module', 'fetch', 'WebSocket',
          'XMLHttpRequest', 'setTimeout', 'setInterval', 'WebAssembly', 'navigator', 'caches',
          'crypto', 'performance', 'WeakRef', 'FinalizationRegistry', 'std', 'os', 'print', 'ask',
          'end', 'host_call']) if (name in root || name in globalThis) found.push(name)
        try { await import('fs'); found.push('import') } catch {}
        try { await import('node:fs'); found.push('import node') } catch {}
        try { found.push(...Object.keys(functions)) } catch {}
        return found`
      equal(await value(engine, script), [])
    },
  },
  {
    name: 'an error does not give a script the functions that run around it',
    run: async (engine) => {
      const take = `
        const taken = []
        const prepare = (error, sites) => { taken.push(...sites); return '' }
        try { Error.prepareStackTrace = prepare } catch {}
        try { Object.defineProperty(Error, 'prepareStackTrace', { value: prepare }) } catch {}
        await functions.f({ toJSON() { new Error('x').stack; return {} } })
        return taken.length`
      const calls = [{ name: 'f', input: {} }]
      const answers = [{ call: 0, at: START, ok: true, value: '' }]
      equal(await value(engine, take, { calls, answers }), 0)
    },
  },
  {
    name: 'an engine that breaks while it is stopped only ends the script',
    run: async (engine) => {
      // The engine frees twice what these functions hold, at some of the places it is stopped.
      const script = `const known = Array.from({ length: 5000 }, (_, i) => 'ref-' + i * 3)
        const rows = Array.from({ length: 1000 }, (_, i) => ({ ref: 'ref-' + i * 7 }))
        for (;;) rows.filter((r) => known.find((k) => k === r.ref))`
      for (const computeMs of [40, 50, 60, 70, 80, 90]) {
        await fails(engine, job(script, limits({ computeMs })), 'time', /was stopped/u)
      }
    },
  },
  {
    name: 'a script makes no code from text and no big number',
    run: async (engine) => {
      const make = `
        const made = []
        for (const f of [() => {}, function* () {}, async () => {}, async function* () {}]) {
          const { constructor } = Object.getPrototypeOf(f)
          try { constructor('return 1'); made.push('called') } catch {}
          try { new constructor('return 1'); made.push('new') } catch {}
        }
        const names = ['eval', 'BigInt', 'BigInt64Array', 'BigUint64Array']
        return [made, names.filter((name) => name in globalThis), (() => {}) instanceof Function]`
      equal(await value(engine, make), [[], [], true])
      for (const big of ['return typeof 5n', 'f(...0x5n)', 'return `${1_0n}`']) {
        await fails(engine, job(big), 'error', /no big numbers/u)
      }
      // The engine says first what does not parse for another reason.
      await fails(engine, job('const s = "5n"; let b = ;'), 'error', /does not parse/u)
      equal(await value(engine, 'const n5n = 5, a = 10; return "n" + n5n + a'), 'n510')
    },
  },
  {
    name: 'a script that changes every built-in changes only itself',
    run: async (engine) => {
      const script = `
        const hostile = () => { throw 1 }
        for (const root of [Object, Array, String, Promise, JSON, Reflect, Math, Map]) {
          for (const at of [root, root.prototype]) {
            for (const name of Object.getOwnPropertyNames(at ?? {})) {
              if (name !== 'prototype') try { at[name] = hostile } catch {}
            }
          }
        }
        return 1`
      const step = await engine(job(script))
      if (step.type === 'waiting') throw new Error('it waits')
      // The next script finds a new engine.
      equal(await value(engine, 'return [1, 2].map((x) => x * 2)'), [2, 4])
      equal(({} as Record<string, unknown>)['polluted'], undefined)
      const proto = await value(engine, 'return JSON.parse(\'{"__proto__":{"polluted":1}}\')')
      equal(Object.getPrototypeOf(proto) === Object.prototype, true)
    },
  },
  {
    name: 'stops an endless loop on time, and says near which line when a function of it runs',
    run: async (engine) => {
      await fails(engine, job('let i = 0\nwhile (true) i++'), 'time', /400 ms/u)
      const calls = 'let i = 0\nconst spin = () => { while (true) i++ }\nspin()'
      await fails(engine, job(calls), 'time', /400 ms.*\(near line 2/u)
    },
  },
  stops(
    'a loop that catches what stops it',
    'for (;;) { try { for (;;) {} } catch {} finally { for (;;) {} } }',
  ),
  stops('a loop outside its own function', '}); while (true) {} (async () => {'),
  stops('a loop of awaits', 'while (true) await null'),
  stops(
    'jobs that make jobs',
    'const f = () => Promise.resolve().then(f); f(); await new Promise(() => {})',
  ),
  stops('a costly regular expression', 'return /^(a+)+$/.test("a".repeat(40) + "b")'),
  stops('a loop in a getter that is read for the result', 'return { get a() { while (true) {} } }'),
  stops('a loop in the message of its error', 'throw { get message() { while (true) {} } }'),
  stops(
    'a loop in a sort',
    'return Array.from({ length: 1e4 }).fill(1).sort(() => { while (true) {} })',
  ),
  {
    name: 'counts the time over all the stretches of a script, from images too',
    run: async (engine) => {
      const script = `for (let i = 0; i < 100; i++) {
        let x = 0
        for (let j = 0; j < 3e6; j++) x += j
        await functions.f({ i })
      }`
      const step = await finish(engine, job(script), () => '', 'image')
      equal(step.type === 'failed' && step.reason, 'time')
    },
  },
  {
    name: 'stops a script that fills its memory, and one that hides it in a catch',
    run: async (engine) => {
      const small = limits({ memoryBytes: 16 * 1024 * 1024 })
      const fill = 'const a = []\nwhile (true) a.push(new Uint8Array(1e6))'
      await fails(engine, job(fill, small), 'memory', /16 MB.*\(line 2/u)
      await fails(engine, job(`try { ${fill} } catch { return 1 }`, small), 'memory', /./u)
      // Where the engine's functions are paid for, this one is too long, and elsewhere too large.
      const large = await engine(job('new Array(1e9).fill(0)', small))
      equal(large.type === 'failed' && ['time', 'memory'].includes(large.reason), true)
    },
  },
  {
    name: 'an answer too large for the memory ends the script',
    run: async (engine) => {
      const step = await engine(
        job('const a = await functions.f(); return a.length', {
          calls: [{ name: 'f', input: {} }],
          answers: [{ call: 0, at: START, ok: true, value: 'x'.repeat(6_000_000) }],
          ...limits({ memoryBytes: 4 * 1024 * 1024 }),
        }),
      )
      equal(step.type === 'failed' && step.reason, 'memory')
    },
  },
  stops('a giant string', 'let s = "x"; while (true) s += s'),
  stops('a giant repeated string', 'return "x".repeat(2 ** 30)'),
  stops('endless recursion', 'const f = () => f(); f()'),
  stops('data nested very deep', 'let a = []; for (let i = 0; i < 1e5; i++) a = [a]; return a'),
  {
    name: 'refuses data that nests too deep for those who read it later',
    run: async (engine) => {
      const deep = 'let a = []; for (let i = 0; i < 300; i++) a = [a];'
      await fails(engine, job(`${deep} return a`), 'not_data', /deeper than 200/u)
      await fails(engine, job(`${deep} await functions.f({ a })`), 'not_data', /deeper than 200/u)
      equal(await value(engine, 'return "[".repeat(300)'), '['.repeat(300))
    },
  },
  {
    name: 'a flood of rejected promises ends as one lost promise',
    run: async (engine) => {
      const flood = 'for (let i = 0; i < 3000; i++) Promise.reject(new Error("x".repeat(1e3)))'
      await fails(engine, job(flood), 'error', /did not await a promise, which failed: x/u)
    },
  },
  stops('source nested very deep', `return ${'['.repeat(20_000)}${']'.repeat(20_000)}`),
  {
    name: 'limits the number of calls, over the whole script',
    run: async (engine) => {
      const flood = 'while (true) functions.f({})'
      await fails(engine, job(flood, limits({ calls: 10 })), 'calls', /more than 10 calls/u)
      const caught = 'while (true) { try { await functions.f({}) } catch {} }'
      const step = await finish(engine, job(caught, limits({ calls: 5 })), () => '', 'image')
      equal(step.type === 'failed' && step.reason, 'calls')
    },
  },
  {
    name: 'limits the size of an input, of a name and of what is returned',
    run: async (engine) => {
      const small = limits({ inputChars: 100, inputsChars: 250, resultChars: 100 })
      const many = 'for (let i = 0; i < 4; i++) await functions.f({ a: "x".repeat(80) })'
      const step = await finish(engine, job(many, small), () => '', 'image')
      equal(step.type === 'failed' && step.reason, 'input')
      await fails(engine, job('await functions.f({ a: "x".repeat(200) })', small), 'input', /100/u)
      await fails(engine, job('await functions["x".repeat(300)]()', small), 'input', /./u)
      await fails(engine, job('return "x".repeat(200)', small), 'result', /100/u)
      const long = await engine(job('throw new Error("x".repeat(1e6))'))
      equal(long.type === 'failed' && long.message.length < 3_000, true)
    },
  },
  {
    name: 'a script that closes its own function is still only a script',
    run: async (engine) => {
      const step = await engine(job('}); globalThis.x = 1; (async () => { return 1'))
      equal(step.type, 'done')
      await fails(engine, job('}); (1'), 'error', /does not parse/u)
      const outside = '}); throw new Error("boo"); (async () => {'
      await fails(engine, job(outside), 'error', /boo/u)
    },
  },
  ...Object.entries(LONG_STEPS).map(([name, script]) => endsSoon(name, script)),
  ...Object.entries(LONG_OPERATORS).map(([name, script]) => ({
    ...endsSoon(name, script),
    needs: 'clock' as const,
  })),
  {
    name: 'does ordinary work on much data in time, with the results JavaScript gives',
    run: async (engine) => {
      const work = `
        const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i, name: 'person ' + (i % 97) }))
        const read = JSON.parse(JSON.stringify(rows))
        const groups = Object.groupBy(read, (r) => r.name)
        const text = 'one two three '.repeat(5000)
        class Pile extends Array {}
        return [
          Object.keys(groups).length,
          read.filter((r) => r.name.includes('96')).length,
          [10, 9, 1].sort(), ['b', undefined, 'a'].toSorted(), [3, 1, 2].sort((x, y) => y - x),
          text.split(' ').length, text.replaceAll('two', '2').length, text.indexOf('zzz'),
          'a-b'.replace('-', (m, at) => at), 'x'.padStart(3, 'ab'), 'aXbX'.split('X', 1),
          [1, [2, [3, [4]]]].flat(2), [1, 2].flatMap((x) => [x, [x]]), [1].concat(2, [3], [[4]]),
          [..."é€"].length, [...new Set([1, 1, 2])], [...new Map([['a', 1]])],
          new Set([1, 2]).union(new Set([3])).size, Object.fromEntries([['k', 1]]),
          [1] instanceof Array, new Pile(1, 2) instanceof Pile, /a/ instanceof RegExp,
          Array.prototype.map.call('ab', (c) => c + c), Array.from({ length: 2 }, (_, i) => i),
          new Uint8Array([1, 2, 3]).slice(1).join(), Number('12'), String(null), new Date(0).getTime(),
          Array.prototype.indexOf.call({ length: 2, 1: 'x' }, 'x'), [NaN].includes(NaN),
        ]`
      equal(await value(engine, work, limits({ computeMs: 2_000 })), [
        97,
        51,
        [1, 10, 9],
        ['a', 'b', null],
        [3, 2, 1],
        15_001,
        60_000,
        -1,
        'a1b',
        'abx',
        ['a'],
        [1, 2, 3, [4]],
        [1, [1], 2, [2]],
        [1, 2, 3, [4]],
        2,
        [1, 2],
        [['a', 1]],
        3,
        { k: 1 },
        true,
        true,
        true,
        ['aa', 'bb'],
        [0, 1],
        '2,3',
        12,
        'null',
        0,
        1,
        true,
      ])
    },
  },
  {
    ...endsSoon(
      'one step after the other, with nothing between them',
      `const s = "a".repeat(3e6), a = s + "b", b = s + "c"\n${'a < b;'.repeat(2e4)}`,
    ),
    needs: 'process',
  },
]

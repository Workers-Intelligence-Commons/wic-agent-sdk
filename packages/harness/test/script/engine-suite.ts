// What the engine of the script mode must hold wherever it runs, attacks included. The cases use no
// test runner, so that the same ones run in a Worker.

import { DEFAULT_SCRIPT_LIMITS, type ScriptJob, type ScriptStep } from '../../src/script-job.ts'

export type RunJob = (job: ScriptJob) => Promise<ScriptStep>
export type EngineCase = {
  name: string
  run: (engine: RunJob) => Promise<void>
  /** Only a process can end this one: in an isolate it would hold the isolate for minutes. */
  needsProcess?: true
}

const START = Date.parse('2026-01-01T00:00:00.000Z')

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

function equal(actual: unknown, expected: unknown) {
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
      await fails(engine, job('return 10n'), 'not_data', /./u)
      await fails(engine, job('const a = {}; a.a = a; return a'), 'not_data', /./u)
      await fails(engine, job('return () => 1'), 'not_data', /function is not JSON/u)
      await fails(engine, job('await functions.f({ a: 1n })'), 'error', /./u)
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
        const root = [].filter.constructor('return this')()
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
    name: 'a script that takes the prelude apart reaches nothing more, and passes no limit',
    run: async (engine) => {
      // The stack of an error made while the prelude calls the host gives its functions.
      const steal = `
        const stolen = []
        Error.prepareStackTrace = (error, sites) => {
          for (const site of sites) { const f = site.getFunction?.(); if (f) stolen.push(f) }
          return ''
        }
        const input = { toJSON() { try { null.x } catch (e) { e.stack } return {} } }
        functions.f(input)
        const values = stolen.flatMap((f) => { try { return [f, f.caller, f.arguments] } catch { return [f] } })
        for (const f of values) {
          for (const args of [[], [1], ['f'], ['f', '{'], ['done', '{', ''], [{}, {}], ['f', '1', 2]]) {
            try { f(...args) } catch {}
          }
        }
        return 'ended'`
      const step = await engine(job(steal, limits({ calls: 5 })))
      if (step.type === 'waiting') {
        equal(step.calls.every((c) => typeof c.name === 'string') && step.calls.length <= 5, true)
      }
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
    name: 'stops an endless loop on time, and says near which line when it makes calls',
    run: async (engine) => {
      await fails(engine, job('let i = 0\nwhile (true) i++'), 'time', /400 ms/u)
      const calls = 'let i = 0\nwhile (true) i = Math.abs(i)'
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
      await fails(engine, job('new Array(1e9).fill(0)', small), 'memory', /./u)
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
  {
    ...stops(
      'a single step that lasts for minutes',
      'const s = "a".repeat(1e6); return s.includes("a".repeat(5e5) + "b")',
    ),
    needsProcess: true,
  },
  {
    ...stops('a conversion of a giant number', 'let x = 3n ** 600000n; while (true) x.toString()'),
    needsProcess: true,
  },
]

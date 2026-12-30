// What runs in the engine before the script: the `functions` object, and the way results reach the
// script. A script can take this code apart, so it holds nothing the script may not have, and the
// host checks by itself everything that comes from it.

/** The name of the script in the engine's stack traces. */
export const SCRIPT_FILE = 'script'
export const PRELUDE_FILE = 'harness'

/**
 * Evaluates to a function that takes what the host gives, `ask`, `end` and the four words of the
 * seed, and returns what the host calls. The random numbers are written here so that a later engine
 * gives the same ones for the same seed: the generator is sfc32.
 */
export const PRELUDE = `(function (ask, end, a, b, c, d) {
  'use strict'
  const { parse, stringify } = JSON
  const { create, defineProperty } = Object
  const ThePromise = Promise
  const TheError = Error
  const TheTypeError = TypeError
  const text = String
  const waiting = create(null)

  const draw = () => {
    const t = (((a + b) | 0) + d) | 0
    d = (d + 1) | 0
    a = b ^ (b >>> 9)
    b = (c + (c << 3)) | 0
    c = (c << 21) | (c >>> 11)
    c = (c + t) | 0
    return t >>> 0
  }
  for (let i = 0; i < 12; i++) draw()
  defineProperty(Math, 'random', {
    value: () => ((draw() >>> 5) * 67108864 + (draw() >>> 6)) / 9007199254740992,
    writable: true,
    configurable: true,
  })

  const json = (value) => {
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw new TheTypeError('a ' + typeof value + ' is not JSON')
    }
    return stringify(value, (key, inner) => {
      if (inner instanceof ThePromise) {
        const where = key === '' ? 'the value' : '"' + key + '"'
        throw new TheTypeError(where + ' is a promise: put await before the call')
      }
      return inner
    })
  }

  const caller = (name) => (input, ...rest) => {
    if (rest.length > 0) throw new TheTypeError(name + ' takes one object')
    const sent = json(input === undefined ? {} : input)
    // Made now, so that its stack says where the call is.
    const error = new TheError('')
    const id = ask(name, sent)
    return new ThePromise((resolve, reject) => {
      waiting[id] = { resolve, reject, error }
    })
  }
  const functions = new Proxy(create(null), {
    get: (_, name) => (typeof name === 'symbol' ? undefined : caller(name)),
  })

  const describe = (error) => {
    let message = ''
    let stack = ''
    try {
      if (typeof error === 'object' && error !== null) {
        stack = text(error.stack)
        const name = error.name === undefined ? '' : text(error.name)
        const said = error.message === undefined ? text(json(error)) : text(error.message)
        message = name === '' || name === 'Error' ? said : name + ': ' + said
      } else message = text(error)
    } catch {
      message = 'an error that cannot be read'
    }
    return [message, stack]
  }
  const threw = (error) => end('error', ...describe(error))
  const returned = (value) => {
    let sent
    try {
      sent = json(value)
    } catch (error) {
      return end('not_data', ...describe(error))
    }
    end('done', sent === undefined ? '' : sent, '')
  }

  return {
    async start(script) {
      let value
      try {
        value = await script(functions)
      } catch (error) {
        return threw(error)
      }
      returned(value)
    },
    deliver(id, ok, value) {
      const call = waiting[id]
      delete waiting[id]
      if (call === undefined) return
      if (ok) return call.resolve(value)
      call.error.message = value
      call.reject(call.error)
    },
    describe,
  }
})`

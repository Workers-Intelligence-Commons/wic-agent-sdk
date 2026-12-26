// What makes the engine's own functions stop on time. The engine looks at its limits between the
// steps of a script, and one call of a function written in C is one step, however much it reads.
// So this code, which runs in the engine before the script, puts a function of its own before each
// of those whose work grows with its data: it charges the work first, and a script that cannot pay
// is ended before the work starts. Where the work cannot be known, it is done here, in steps.

export const METER_FILE = 'meter'

/**
 * Evaluates to a function that takes `charge`, which the host gives and which throws once the script
 * is out of time. Charges are in nanoseconds, and rough: the rates are those of a slow computer.
 */
export const METER = `(function (charge) {
  'use strict'
  const { apply, construct, ownKeys, get, set, has, deleteProperty } = Reflect
  const { defineProperty, getOwnPropertyDescriptor, getPrototypeOf, is } = Object
  const { isArray } = Array
  const { isView } = ArrayBuffer
  const { iterator, isConcatSpreadable } = Symbol
  const TheProxy = Proxy
  const TheTypeError = TypeError
  const TheRangeError = RangeError
  const TheRegExp = RegExp
  const TheSet = Set
  const text = String

  const BASE = 200
  const PER_UNIT = 20
  /** Work below this is added up before the host hears of it. */
  const NOTABLE = 100000
  let owed = 0
  const pay = (ns) => {
    if (!(ns > 0)) return
    owed += ns
    if (owed < NOTABLE) return
    const due = owed
    owed = 0
    charge(due)
  }

  const put = (owner, key, value) => defineProperty(owner, key, { value })
  /** Puts \`make(original, key)\` in the place of a function, under the same name. */
  const replace = (owner, key, make) => {
    const found = getOwnPropertyDescriptor(owner, key)
    if (found === undefined || typeof found.value !== 'function') return
    const original = found.value
    const made = make(original, key)
    defineProperty(made, 'name', { value: original.name, configurable: true })
    defineProperty(made, 'length', { value: original.length, configurable: true })
    defineProperty(owner, key, { ...found, value: made })
  }
  const replaceAll = (owner, except, make) => {
    for (const key of ownKeys(owner)) {
      if (key !== 'constructor' && !except.includes(key)) replace(owner, key, make)
    }
  }
  /** Puts a stand-in before a constructor, which \`instanceof\` and subclasses see through. */
  const stand = (name, handler) => {
    const original = globalThis[name]
    if (original === undefined) return
    const made = new TheProxy(original, handler)
    defineProperty(globalThis, name, { value: made, writable: true, configurable: true })
    if (original.prototype) put(original.prototype, 'constructor', made)
  }

  // The stack of an error gives the functions that are running, those written in C included.
  defineProperty(Error, 'prepareStackTrace', {
    value: undefined,
    writable: false,
    configurable: false,
  })

  // Code made from text would escape what is checked in the source of the script.
  const refuse = () => {
    throw new TheTypeError('a script cannot make code from text')
  }
  delete globalThis.eval
  for (const f of [function* () {}, async () => {}, async function* () {}]) {
    put(getPrototypeOf(f), 'constructor', refuse)
  }
  stand('Function', { apply: refuse, construct: refuse })

  // Without big numbers, no operator takes long on a small value. The host refuses their literals.
  delete globalThis.BigInt
  delete globalThis.BigInt64Array
  delete globalThis.BigUint64Array
  for (const name of ['getBigInt64', 'getBigUint64', 'setBigInt64', 'setBigUint64']) {
    delete DataView.prototype[name]
  }

  // A proxy can lie about its length, and what it does not say runs in C.
  const proxies = new WeakSet()
  const isProxy = proxies.has.bind(proxies)
  const addProxy = proxies.add.bind(proxies)
  replace(TheProxy, 'revocable', (original) => (...args) => {
    const made = original(...args)
    addProxy(made.proxy)
    return made
  })
  stand('Proxy', {
    construct(target, args) {
      const made = construct(target, args)
      addProxy(made)
      return made
    },
  })

  const isTrueArray = (value) => isArray(value) && !isProxy(value)
  /** Gives the engine an object through functions of this code, so that each access is a step. */
  const steps = {
    get: (target, key) => target[key],
    set: (target, key, value) => set(target, key, value),
    has: (target, key) => has(target, key),
    deleteProperty: (target, key) => deleteProperty(target, key),
  }
  const inSteps = (value) => new TheProxy(value, steps)
  const isObject = (value) =>
    (typeof value === 'object' && value !== null) || typeof value === 'function'

  // Text.
  const sizeOf = (value) =>
    typeof value === 'string' || isTrueArray(value) ? value.length : 0
  const thisText = (value) =>
    typeof value === 'string' || value === undefined || value === null ? value : text(value)
  const MAX_PATTERN = 5000
  /** Between two steps, a pattern can be compared whole to each place of a text. */
  const checkPattern = (source) => {
    if (sizeOf(source) > MAX_PATTERN) {
      throw new TheRangeError('a pattern may hold ' + MAX_PATTERN + ' characters')
    }
  }
  const findIn = String.prototype.indexOf
  const cutOut = String.prototype.slice
  /** What a replacement text stands for, as a function, so that each place it goes to is a step. */
  const expander = (model) => {
    const parts = []
    let from = 0
    while (true) {
      const at = apply(findIn, model, ['$', from])
      if (at < 0) break
      const mark = model[at + 1]
      const known = mark === '$' || mark === '&' || mark === '\\x60' || mark === "'"
      parts[parts.length] = apply(cutOut, model, [from, known ? at : at + 1])
      if (known) parts[parts.length] = { mark }
      from = at + (known ? 2 : 1)
    }
    if (parts.length === 0) return () => model
    parts[parts.length] = apply(cutOut, model, [from])
    return (found, at, whole) => {
      let out = ''
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        if (typeof part === 'string') out += part
        else if (part.mark === '$') out += '$'
        else if (part.mark === '&') out += found
        else if (part.mark === "'") out += apply(cutOut, whole, [at + found.length])
        else out += apply(cutOut, whole, [0, at])
      }
      return out
    }
  }
  const searches = ['indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'split']
  const swaps = ['replace', 'replaceAll']
  /** Compared characters beyond which a search is refused: it could last for minutes. */
  const MAX_COMPARED = 2e8
  for (const name of [...searches, ...swaps]) {
    replace(String.prototype, name, (original) =>
      function (sought, ...rest) {
        const self = thisText(this)
        let wanted = sought
        if (isObject(sought)) {
          // A pattern has its own way to search, which goes in steps.
          const key = name === 'split' ? Symbol.split : name[0] === 'r' ? Symbol.replace : undefined
          const own = key === undefined ? sought instanceof TheRegExp : sought[key] !== undefined
          if (own) {
            pay(BASE + sizeOf(self) * PER_UNIT)
            return apply(original, self, [sought, ...rest])
          }
          wanted = text(sought)
        }
        const size = sizeOf(self)
        const compared = size * (sizeOf(wanted) || 1)
        if (compared > MAX_COMPARED && name !== 'startsWith' && name !== 'endsWith') {
          throw new TheRangeError(
            'a text of ' + size + ' characters is too long to search for one of ' + wanted.length
              + ': search for a shorter one',
          )
        }
        pay(BASE + size * PER_UNIT + compared / 2)
        const given = name === 'replaceAll' && typeof rest[0] !== 'function'
          ? [expander(text(rest[0]))]
          : rest
        const result = apply(original, self, [wanted, ...given])
        pay(sizeOf(result) * PER_UNIT)
        return result
      })
  }
  for (const name of ['match', 'matchAll', 'search']) {
    replace(String.prototype, name, (original) =>
      function (sought) {
        const self = thisText(this)
        const own = isObject(sought) && sought[Symbol[name]] !== undefined
        const wanted = own || sought === undefined ? sought : text(sought)
        if (!own) checkPattern(wanted)
        pay(BASE + sizeOf(self) * PER_UNIT)
        return apply(original, self, [wanted])
      })
  }
  delete RegExp.prototype.compile
  const quick = ['match', 'matchAll', 'search', 'at', 'charAt', 'charCodeAt', 'codePointAt', 'toString', 'valueOf', iterator]
  replaceAll(String.prototype, [...quick, ...searches, ...swaps], (original) =>
    function (...args) {
      const self = thisText(this)
      pay(BASE + (sizeOf(self) + sizeOf(args[0])) * PER_UNIT)
      const result = apply(original, self, args)
      pay(sizeOf(result) * PER_UNIT)
      return result
    })

  /** Functions that read their arguments, texts most of all. */
  const reader = (original) =>
    function (...args) {
      let size = args.length
      for (let i = 0; i < args.length; i++) size += sizeOf(args[i])
      pay(BASE + size * PER_UNIT)
      const result = apply(original, this, args)
      pay(sizeOf(result) * PER_UNIT)
      return result
    }
  const readers = ['parseInt', 'parseFloat', 'encodeURI', 'encodeURIComponent', 'decodeURI',
    'decodeURIComponent', 'escape', 'unescape', 'btoa', 'atob']
  for (const name of readers) replace(globalThis, name, reader)
  replace(JSON, 'parse', reader)
  const isEnumerable = Object.prototype.propertyIsEnumerable
  // A value may be reached by many ways, and is written once for each: a function called for each
  // of them makes each a step.
  replace(JSON, 'stringify', (original) =>
    function (value, change, space) {
      let each = change
      if (isArray(change)) {
        const names = new TheSet()
        for (let i = 0; i < change.length; i++) {
          const name = change[i]
          const isName = typeof name === 'string' || typeof name === 'number'
          if (isName || name instanceof String || name instanceof Number) names.add(text(name))
        }
        each = (key, inner) => {
          if (!isObject(inner) || typeof inner === 'function' || isArray(inner)) return inner
          const kept = {}
          for (const name of names) {
            if (!apply(isEnumerable, inner, [name])) continue
            const value = inner[name]
            defineProperty(kept, name, { value, enumerable: true, configurable: true })
          }
          return kept
        }
      } else if (typeof change !== 'function') each = (key, inner) => inner
      const result = original(value, each, space)
      pay(BASE + sizeOf(result) * PER_UNIT)
      return result
    })
  put(Number, 'parseFloat', parseFloat)
  put(Number, 'parseInt', parseInt)
  replace(String, 'raw', reader)
  replace(RegExp, 'escape', reader)
  for (const name of ['String', 'Number', 'RegExp', 'Date']) {
    const cost = (args) => {
      if (name === 'RegExp') checkPattern(args[0])
      pay(BASE + sizeOf(args[0]) * PER_UNIT)
    }
    stand(name, {
      apply(target, self, args) {
        cost(args)
        return apply(target, self, args)
      },
      construct(target, args, made) {
        cost(args)
        return construct(target, args, made)
      },
    })
  }

  // Arrays. An array that is a real one has the length it says; anything else goes in steps.
  const arrays = Array.prototype
  const LONG = 1000
  const withThis = (original, self, args, rate) => {
    if (isTrueArray(self)) {
      pay(BASE + self.length * rate)
      return apply(original, self, args)
    }
    if (!isObject(self)) return apply(original, self, args)
    const guarded = inSteps(self)
    const result = apply(original, guarded, args)
    return result === guarded ? self : result
  }
  const own = ['at', 'push', 'pop', 'concat', 'flat', 'flatMap', 'indexOf', 'lastIndexOf',
    'includes', 'sort', 'toSorted', iterator, Symbol.unscopables]
  replaceAll(arrays, own, (original) =>
    function (...args) {
      return withThis(original, this, args, PER_UNIT)
    })
  for (const name of ['indexOf', 'lastIndexOf', 'includes']) {
    replace(arrays, name, (original) =>
      function (...args) {
        const [sought] = args
        // Each comparison may read the whole of a long text, so each is a step.
        const self = typeof sought === 'string' && sought.length > LONG && isObject(this)
          ? new TheProxy(this, {
              ...steps,
              get(target, key) {
                pay(sought.length)
                return target[key]
              },
            })
          : this
        return self === this
          ? withThis(original, this, args, PER_UNIT)
          : apply(original, self, args)
      })
  }
  const byText = (x, y) => {
    const a = text(x)
    const b = text(y)
    pay(BASE + sizeOf(a) + sizeOf(b))
    return a < b ? -1 : a > b ? 1 : 0
  }
  const isShort = (value) =>
    typeof value === 'number' || (typeof value === 'string' && value.length <= LONG)
  for (const name of ['sort', 'toSorted']) {
    replace(arrays, name, (original) =>
      function (...args) {
        let compare = args[0]
        if (compare === undefined && isObject(this)) {
          let short = isTrueArray(this)
          for (let i = 0; short && i < this.length; i++) short = isShort(this[i])
          if (!short) compare = byText
        }
        return withThis(original, this, [compare], PER_UNIT * 20)
      })
  }
  const flatten = (out, value, depth) => {
    const { length } = value
    for (let i = 0; i < length; i++) {
      if (!(i in value)) continue
      const item = value[i]
      if (depth >= 1 && isArray(item)) flatten(out, item, depth - 1)
      else out[out.length] = item
    }
    return out
  }
  replace(arrays, 'flat', () =>
    function (depth) {
      return flatten([], this, depth === undefined ? 1 : +depth)
    })
  replace(arrays, 'flatMap', () =>
    function (change, self) {
      const out = []
      const { length } = this
      for (let i = 0; i < length; i++) {
        if (!(i in this)) continue
        const item = apply(change, self, [this[i], i, this])
        if (isArray(item)) flatten(out, item, 0)
        else out[out.length] = item
      }
      return out
    })
  replace(arrays, 'concat', (original) =>
    function (...args) {
      const parts = [this, ...args]
      let size = 0
      let plain = true
      for (const part of parts) {
        if (isTrueArray(part)) size += part.length
        else if (isObject(part)) plain = false
      }
      if (plain) {
        pay(BASE + size * PER_UNIT)
        return apply(original, this, args)
      }
      const out = []
      for (const part of parts) {
        const spread = isObject(part) ? part[isConcatSpreadable] : false
        if (spread === undefined ? isArray(part) : spread) {
          const start = out.length
          const { length } = part
          for (let i = 0; i < length; i++) if (i in part) out[start + i] = part[i]
          out.length = start + length
        } else out[out.length] = part
      }
      return out
    })
  replaceAll(Array, ['isArray', 'prototype'], reader)

  // Bytes.
  const bytes = getPrototypeOf(Uint8Array.prototype)
  const lengthOf = getOwnPropertyDescriptor(bytes, 'length').get
  /** The items of something as numbers, each one read in a step; undefined when they are already. */
  const numbers = (source) => {
    if (!isObject(source) || isView(source)) return undefined
    if (isTrueArray(source)) {
      let plain = true
      for (let i = 0; plain && i < source.length; i++) plain = typeof source[i] === 'number'
      if (plain) return undefined
    }
    const out = []
    const read = (item) => {
      pay(sizeOf(item) * PER_UNIT)
      out[out.length] = +item
    }
    if (source[iterator] !== undefined && source[iterator] !== null) for (const i of source) read(i)
    else if (typeof source.length === 'number') {
      const { length } = source
      for (let i = 0; i < length; i++) read(source[i])
    } else return undefined
    return out
  }
  const Bytes = getPrototypeOf(Uint8Array)
  replace(Bytes, 'from', (original) =>
    function (source, change, self) {
      if (change !== undefined) return apply(original, this, [source, change, self])
      return apply(original, this, [numbers(source) ?? source])
    })
  replace(bytes, 'set', (original) =>
    function (source, at) {
      const items = numbers(source) ?? source
      pay(BASE + (sizeOf(items) || +items?.length || 0) * PER_UNIT)
      return apply(original, this, [items, at])
    })
  const views = ['set', 'at', 'with', 'subarray', 'values', 'keys', 'entries', iterator]
  replaceAll(bytes, views, (original, key) => {
    const isText = key === 'join' || key === 'toString' || key === 'toLocaleString'
    const rate = isText ? PER_UNIT * 10 : PER_UNIT / 4
    return function (...args) {
      pay(BASE + (apply(lengthOf, this, []) + sizeOf(args[0])) * rate)
      return apply(original, this, args)
    }
  })
  const bufferSize = getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
  replaceAll(ArrayBuffer.prototype, [], (original) =>
    function (...args) {
      pay(BASE + apply(bufferSize, this, []))
      return apply(original, this, args)
    })
  delete globalThis.SharedArrayBuffer
  const sized = {
    apply(target, self, args) {
      pay(BASE + (typeof args[0] === 'number' ? args[0] : sizeOf(args[0])) * 2)
      return apply(target, self, args)
    },
    construct(target, args, made) {
      pay(BASE + (typeof args[0] === 'number' ? args[0] : sizeOf(args[0])) * 2)
      const items = target.prototype instanceof Bytes ? numbers(args[0]) : undefined
      return construct(target, items ? [items] : args, made)
    },
  }
  for (const name of ['Array', 'ArrayBuffer', 'Uint8ClampedArray', 'Int8Array', 'Uint8Array',
    'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array',
    'Float64Array']) stand(name, sized)

  // Collections. What they are filled from can be endless without filling anything.
  const collect = (add) => ({
    construct(target, args, made) {
      const [source] = args
      if (source === undefined || source === null) return construct(target, [], made)
      if (isTrueArray(source) && source.length < 1e6) {
        pay(BASE + source.length * PER_UNIT * 5)
        return construct(target, [source], made)
      }
      const filled = construct(target, [], made)
      for (const item of source) add(filled, item)
      return filled
    },
  })
  const adder = (name, method) => {
    const add = globalThis[name].prototype[method]
    return method === 'add'
      ? (filled, item) => apply(add, filled, [item])
      : (filled, item) => apply(add, filled, [item[0], item[1]])
  }
  for (const name of ['Set', 'WeakSet']) stand(name, collect(adder(name, 'add')))
  for (const name of ['Map', 'WeakMap']) stand(name, collect(adder(name, 'set')))
  const setSize = getOwnPropertyDescriptor(TheSet.prototype, 'size').get
  const setEach = TheSet.prototype.forEach
  const setAdd = TheSet.prototype.add
  for (const name of ['isDisjointFrom', 'isSubsetOf', 'isSupersetOf', 'intersection', 'difference',
    'symmetricDifference', 'union']) {
    replace(TheSet.prototype, name, (original) =>
      function (other) {
        const copy = new TheSet()
        apply(setEach, other, [(item) => apply(setAdd, copy, [item])])
        pay(BASE + apply(setSize, this, []) * PER_UNIT * 5)
        return apply(original, this, [copy])
      })
  }
  const steppers = Iterator.prototype
  replace(steppers, 'drop', (original) =>
    function (count) {
      const left = +count
      pay(BASE + left * PER_UNIT)
      return apply(original, this, [left])
    })
  replace(steppers, 'includes', () =>
    function (sought, skipped = 0) {
      let left = +skipped
      for (const item of { [iterator]: () => this }) {
        if (left > 0) left--
        else if (item === sought || is(item, sought)) return true
      }
      return false
    })

  replace(steppers, 'join', () =>
    function (separator = ',') {
      const between = text(separator)
      let out = ''
      let isFirst = true
      for (const item of { [iterator]: () => this }) {
        if (!isFirst) out += between
        isFirst = false
        if (item !== undefined && item !== null) out += text(item)
      }
      return out
    })

  // Objects.
  const keyed = (original) =>
    function (...args) {
      for (let i = 0; i < args.length; i++) {
        if (isObject(args[i])) pay(BASE + ownKeys(args[i]).length * PER_UNIT * 5)
      }
      return apply(original, this, args)
    }
  for (const name of ['defineProperties', 'getOwnPropertyNames', 'getOwnPropertySymbols', 'keys',
    'values', 'entries', 'getOwnPropertyDescriptors', 'assign', 'seal', 'freeze', 'isSealed',
    'isFrozen']) replace(Object, name, keyed)
  replace(Object, 'fromEntries', () =>
    function (source) {
      const out = {}
      for (const item of source) {
        defineProperty(out, item[0], {
          value: item[1],
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
      return out
    })
  replace(Reflect, 'ownKeys', keyed)
})`

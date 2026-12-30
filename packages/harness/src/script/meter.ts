// What runs in the engine before the script, after the prelude. It takes out of the language what
// would make a value of a few characters compute for long. Then, where nothing outside the engine can
// end a script, it makes the engine's own functions stop on time: the engine looks at its limits
// between the steps of a script, and one call of a function written in C is one step, however much it
// reads. So a function of this code stands before each of those whose work grows with its data, and
// charges what the call reads or writes. An ordinary script must never notice it, so a price is that
// of the engine alone, measured, and a call that reads little of a long text pays little.

export const METER_FILE = 'meter'

/**
 * Evaluates to a function that takes `charge`, which the host gives and which throws once the script
 * is out of time, or undefined when nothing is to be paid. Charges are in nanoseconds.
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

  /** Of a call, whatever it reads. */
  const BASE = 200
  /** Of one character searched, compared, copied by a cut, and written by the other functions. */
  const SEARCHED = 10
  const COMPARED = 0.5
  const COPIED = 0.5
  const WRITTEN = 5
  /** Of one item of an array without a value there, which the engine looks for in the prototypes. */
  const HOLE = 65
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

  // It would change a pattern after its check, and this memory outlives the engine.
  delete RegExp.prototype.compile
  delete globalThis.SharedArrayBuffer
  if (charge === undefined) return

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

  const { floor, log2, max, min } = Math
  const whole = (value) => {
    const n = +value
    return n !== n ? 0 : n < 0 ? -floor(-n) : floor(n)
  }
  /** A place given to a function of arrays, where a negative one counts from the end. */
  const placeIn = (value, size, missing) => {
    if (value === undefined) return missing
    const n = whole(value)
    return n < 0 ? max(size + n, 0) : min(n, size)
  }

  // Text.
  const sizeOf = (value) =>
    typeof value === 'string' || isTrueArray(value) ? value.length : 0
  const thisText = (value) =>
    typeof value === 'string' || value === undefined || value === null ? value : text(value)
  const MAX_PATTERN = 5000
  /** Between two steps, each way of a pattern can be compared whole to each place of a text. */
  const checkPattern = (source) => {
    if (sizeOf(source) <= MAX_PATTERN) return
    let from = 0
    while (from <= source.length) {
      const bar = apply(findIn, source, ['|', from])
      const end = bar < 0 ? source.length : bar
      if (end - from > MAX_PATTERN) {
        throw new TheRangeError('a pattern may hold ' + MAX_PATTERN + ' characters between two |')
      }
      from = end + 1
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
  const findLastIn = String.prototype.lastIndexOf
  const startsAt = String.prototype.startsWith
  /**
   * How many characters are searched at once. The rest of a longer text is compared at each place
   * where its start is found, so that a search pays for what it compares.
   */
  const HEAD = 16
  const find = (self, wanted, from) => {
    const isShort = wanted.length <= HEAD
    const head = isShort ? wanted : apply(cutOut, wanted, [0, HEAD])
    let start = from
    while (true) {
      const at = apply(findIn, self, [head, start])
      pay(BASE + ((at < 0 ? self.length : at) - start) * SEARCHED)
      if (at < 0 || isShort) return at
      pay(wanted.length * COMPARED)
      if (apply(startsAt, self, [wanted, at])) return at
      start = at + 1
    }
  }
  const findLast = (self, wanted, from) => {
    const isShort = wanted.length <= HEAD
    const head = isShort ? wanted : apply(cutOut, wanted, [0, HEAD])
    let start = min(from, self.length - wanted.length)
    while (start >= 0) {
      const at = apply(findLastIn, self, [head, start])
      pay(BASE + (start - max(at, 0)) * SEARCHED)
      if (at < 0 || isShort) return at
      pay(wanted.length * COMPARED)
      if (apply(startsAt, self, [wanted, at])) return at
      start = at - 1
    }
    return -1
  }
  const copied = (value) => {
    pay(BASE + value.length * COPIED)
    return value
  }
  /** Each takes a text and the text to search in it, both checked, then the other arguments. */
  const searches = {
    indexOf: (self, wanted, [at]) => find(self, wanted, min(max(whole(at), 0), self.length)),
    includes: (self, wanted, [at]) => find(self, wanted, min(max(whole(at), 0), self.length)) >= 0,
    lastIndexOf(self, wanted, [at]) {
      const n = +at
      return findLast(self, wanted, n !== n ? self.length : max(whole(n), 0))
    },
    split(self, wanted, [limit], original) {
      if (wanted.length <= HEAD) {
        if (limit === undefined) pay(BASE + self.length * SEARCHED)
        const parts = apply(original, self, [wanted, limit])
        let read = parts.length * HOLE
        if (limit !== undefined) for (const part of parts) read += part.length * SEARCHED
        pay(BASE + read)
        return parts
      }
      const most = limit === undefined ? 2 ** 32 - 1 : limit >>> 0
      const parts = []
      let from = 0
      while (parts.length < most) {
        const at = find(self, wanted, from)
        parts[parts.length] = copied(apply(cutOut, self, at < 0 ? [from] : [from, at]))
        if (at < 0) break
        from = at + wanted.length
      }
      return parts
    },
    replace(self, wanted, [change]) {
      const make = typeof change === 'function' ? change : expander(text(change))
      const at = find(self, wanted, 0)
      if (at < 0) return self
      const made = text(make(wanted, at, self))
      const rest = apply(cutOut, self, [at + wanted.length])
      return copied(apply(cutOut, self, [0, at]) + made + rest)
    },
    replaceAll(self, wanted, [change], original) {
      const isMade = typeof change === 'function'
      const model = isMade ? change : text(change)
      if (wanted.length <= HEAD) {
        pay(BASE + self.length * SEARCHED)
        return copied(apply(original, self, [wanted, model]))
      }
      const make = isMade ? model : expander(model)
      let out = ''
      let from = 0
      while (true) {
        const at = find(self, wanted, from)
        out += apply(cutOut, self, at < 0 ? [from] : [from, at])
        if (at < 0) return copied(out)
        out += text(make(wanted, at, self))
        from = at + wanted.length
      }
    },
  }
  /** Of one character, for a pattern that goes on after each place it finds, without a step. */
  const MATCHED = 20
  const payPattern = (self, pattern, isWhole) =>
    pay(BASE + (isWhole || pattern.global === true ? sizeOf(self) * MATCHED : 0))
  for (const name of ownKeys(searches)) {
    const search = searches[name]
    const own = name === 'split' ? Symbol.split : name[0] === 'r' ? Symbol.replace : undefined
    replace(String.prototype, name, (original) =>
      function (sought, ...rest) {
        const self = thisText(this)
        if (self === undefined || self === null) return apply(original, self, [sought, ...rest])
        if (isObject(sought)) {
          // A pattern has its own way to search, which goes in steps.
          if (own === undefined ? sought instanceof TheRegExp : sought[own] !== undefined) {
            if (own !== undefined) payPattern(self, sought, name === 'split')
            return apply(original, self, [sought, ...rest])
          }
        } else if (sought === undefined && name === 'split') {
          return apply(original, self, [sought, ...rest])
        }
        return search(self, text(sought), rest, original)
      })
  }
  for (const name of ['startsWith', 'endsWith']) {
    replace(String.prototype, name, (original) =>
      function (sought, ...rest) {
        pay(BASE + sizeOf(sought) * COMPARED)
        return apply(original, thisText(this), [sought, ...rest])
      })
  }
  for (const name of ['match', 'matchAll', 'search']) {
    replace(String.prototype, name, (original) =>
      function (sought) {
        const self = thisText(this)
        const own = isObject(sought) && sought[Symbol[name]] !== undefined
        const wanted = own || sought === undefined ? sought : text(sought)
        if (own) payPattern(self, name === 'match' ? sought : {})
        else checkPattern(wanted)
        return apply(original, self, [wanted])
      })
  }
  /** Of one character read, for the functions that read the whole of their text. */
  const reads = {
    __proto__: null,
    toUpperCase: 12, toLowerCase: 12, toLocaleUpperCase: 12, toLocaleLowerCase: 12,
    normalize: 45, localeCompare: 9, isWellFormed: 1, toWellFormed: 1,
  }
  const cuts = ['slice', 'substring', 'substr']
  const trims = ['trim', 'trimStart', 'trimEnd']
  const quick = ['match', 'matchAll', 'search', 'startsWith', 'endsWith', 'at', 'charAt',
    'charCodeAt', 'codePointAt', 'toString', 'valueOf', iterator]
  replaceAll(String.prototype, [...quick, ...ownKeys(searches)], (original, key) => {
    const read = reads[key] ?? 0
    const isTrim = trims.includes(key)
    const written = isTrim || cuts.includes(key) ? COPIED : WRITTEN
    return function (...args) {
      const self = thisText(this)
      pay(BASE + (sizeOf(self) + sizeOf(args[0])) * read)
      const result = apply(original, self, args)
      pay(sizeOf(result) * written + (isTrim ? (sizeOf(self) - result.length) * WRITTEN : 0))
      return result
    }
  })

  /** Functions that read their arguments, texts most of all, at a rate for each character. */
  const reader = (rate) => (original) =>
    function (...args) {
      let size = args.length
      for (let i = 0; i < args.length; i++) size += sizeOf(args[i])
      pay(BASE + size * rate)
      const result = apply(original, this, args)
      pay(sizeOf(result) * COPIED)
      return result
    }
  const readers = { parseInt: 9, parseFloat: 9, encodeURI: 23, encodeURIComponent: 23,
    decodeURI: 23, decodeURIComponent: 23, escape: 23, unescape: 23, btoa: 1, atob: 1 }
  for (const name of ownKeys(readers)) replace(globalThis, name, reader(readers[name]))
  replace(JSON, 'parse', reader(20))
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
      pay(BASE + sizeOf(result) * WRITTEN)
      return result
    })
  put(Number, 'parseFloat', parseFloat)
  put(Number, 'parseInt', parseInt)
  replace(String, 'raw', reader(WRITTEN))
  replace(RegExp, 'escape', reader(WRITTEN))
  const made = { String: 0, Number: 9, RegExp: 50, Date: 1 }
  for (const name of ownKeys(made)) {
    const cost = (args) => {
      if (name === 'RegExp') checkPattern(args[0])
      pay(BASE + (typeof args[0] === 'string' ? args[0].length * made[name] : 0))
    }
    stand(name, {
      apply(target, self, args) {
        cost(args)
        return apply(target, self, args)
      },
      construct(target, args, by) {
        cost(args)
        return construct(target, args, by)
      },
    })
  }

  // Arrays. An array that is a real one has the length it says; anything else goes in steps.
  const arrays = Array.prototype
  const LONG = 1000
  /** Whether an array has places without a value, which only its last place tells at no cost. */
  const isSparse = (self) => self.length > LONG && (self.length > 2e6 || !(self.length - 1 in self))
  const payItems = (self, count, rate) =>
    pay(BASE + count * (isSparse(self) ? max(rate, HOLE) : rate))
  const withThis = (original, self, args, rate) => {
    if (isTrueArray(self)) {
      if (rate !== undefined) payItems(self, self.length, rate)
      return apply(original, self, args)
    }
    if (!isObject(self)) return apply(original, self, args)
    const guarded = inSteps(self)
    const result = apply(original, guarded, args)
    return result === guarded ? self : result
  }
  /**
   * Of one item, for the functions that go through the whole array. The others call a function of
   * the script for each item, which is a step already.
   */
  const passes = {
    __proto__: null,
    shift: 0.5, unshift: 3, reverse: 2, toReversed: 16, with: 16, fill: 7, copyWithin: 100,
    toSpliced: 40, join: 50, toLocaleString: 100,
    // These read an item only when it is asked for.
    keys: undefined, values: undefined, entries: undefined,
  }
  const own = ['at', 'push', 'pop', 'concat', 'flat', 'flatMap', 'indexOf', 'lastIndexOf',
    'includes', 'sort', 'toSorted', 'slice', 'splice', iterator, Symbol.unscopables]
  replaceAll(arrays, own, (original, key) => {
    const rate = key in passes ? passes[key] : 0
    return function (...args) {
      const result = withThis(original, this, args, rate)
      if (key === 'join') pay(sizeOf(result) * WRITTEN)
      return result
    }
  })
  replace(arrays, 'slice', (original) =>
    function (start, end) {
      if (!isTrueArray(this)) return withThis(original, this, [start, end])
      const from = placeIn(start, this.length, 0)
      const to = placeIn(end, this.length, this.length)
      payItems(this, max(to - from, 0), 16)
      return apply(original, this, [from, to])
    })
  replace(arrays, 'splice', (original) =>
    function (...args) {
      if (!isTrueArray(this) || args.length === 0) return withThis(original, this, args)
      const { length } = this
      const from = placeIn(args[0], length, 0)
      const taken = args.length === 1 ? length - from : min(max(whole(args[1]), 0), length - from)
      const added = max(args.length - 2, 0)
      const moved = added === taken ? 0 : length - from - taken
      payItems(this, moved + taken + added, 200)
      args[0] = from
      if (args.length > 1) args[1] = taken
      return apply(original, this, args)
    })
  /** Of one item compared with the one that is searched. */
  const MET = 6
  const isLongText = (sought) => typeof sought === 'string' && sought.length > LONG
  /** Each comparison may read the whole of a long text, so each is a step. */
  const findLong = (self, sought, at, isBackward) => {
    const { length } = self
    const n = whole(at)
    const place = n < 0 ? length + n : n
    const start = isBackward ? min(at === undefined ? length : place, length - 1) : max(place, 0)
    for (let i = start; isBackward ? i >= 0 : i < length; i += isBackward ? -1 : 1) {
      const item = self[i]
      if (typeof item !== 'string' || item.length !== sought.length) continue
      pay(sought.length * COMPARED)
      if (item === sought) return i
    }
    return -1
  }
  const findItem = arrays.indexOf
  for (const name of ['indexOf', 'lastIndexOf']) {
    const isBackward = name === 'lastIndexOf'
    replace(arrays, name, (original) =>
      function (...args) {
        if (isObject(this) && isLongText(args[0])) {
          return findLong(this, args[0], args.length > 1 ? whole(args[1]) : undefined, isBackward)
        }
        if (!isTrueArray(this) || isSparse(this)) return withThis(original, this, args, MET)
        const { length } = this
        const start = isBackward ? 0 : placeIn(args[1], length, 0)
        const at = apply(original, this, args)
        const read = isBackward ? length - max(at, 0) : (at < 0 ? length : at) - start
        pay(BASE + read * MET)
        return at
      })
  }
  replace(arrays, 'includes', (original) =>
    function (...args) {
      const [sought, at] = args
      if (isObject(this) && isLongText(sought)) return findLong(this, sought, at, false) >= 0
      // Only these two are found by one of the functions and not by the other.
      if (!isTrueArray(this) || isSparse(this) || sought !== sought || sought === undefined) {
        return withThis(original, this, args, MET)
      }
      const start = placeIn(at, this.length, 0)
      const found = apply(findItem, this, [sought, start])
      pay(BASE + ((found < 0 ? this.length : found) - start) * MET)
      return found >= 0
    })
  const byText = (x, y) => {
    const a = text(x)
    const b = text(y)
    pay(BASE + (a.length + b.length) * COMPARED)
    return a < b ? -1 : a > b ? 1 : 0
  }
  const isShort = (value) => typeof value === 'number' || (typeof value === 'string' && value.length <= LONG)
  for (const name of ['sort', 'toSorted']) {
    replace(arrays, name, (original) =>
      function (...args) {
        let compare = args[0]
        // Of one item each time the array is cut in two. A number is written as a text to compare it.
        let rate = 30
        if (compare === undefined && isObject(this)) {
          let short = isTrueArray(this)
          let numbers = false
          for (let i = 0; short && i < this.length; i++) {
            short = isShort(this[i])
            numbers ||= typeof this[i] === 'number'
          }
          if (!short) compare = byText
          else rate = (numbers ? 85 : 16) * log2(this.length + 1)
        }
        return withThis(original, this, [compare], rate)
      })
  }
  const refuseNothing = () => {
    throw new TheTypeError('not an object')
  }
  const { species } = Symbol
  /** The array that a function of \`self\` fills, which is of the class of \`self\`. */
  const madeBy = (self) => {
    if (!isArray(self)) return []
    let maker = self.constructor
    if (isObject(maker)) maker = maker[species] ?? undefined
    return maker === undefined || maker === Array ? [] : new maker(0)
  }
  const append = (out, at, value) =>
    defineProperty(out, at, { value, writable: true, enumerable: true, configurable: true })
  /** Puts the items of \`value\` in \`out\` from \`at\` on, and gives the place after them. */
  const flatten = (out, at, value, depth) => {
    const { length } = value
    for (let i = 0; i < length; i++) {
      if (!(i in value)) continue
      const item = value[i]
      if (depth >= 1 && isArray(item)) at = flatten(out, at, item, depth - 1)
      else append(out, at++, item)
    }
    return at
  }
  replace(arrays, 'flat', () =>
    function (depth) {
      const self = Object(this ?? refuseNothing())
      const levels = depth === undefined ? 1 : +depth
      const out = madeBy(self)
      flatten(out, 0, self, levels)
      return out
    })
  replace(arrays, 'flatMap', () =>
    function (change, by) {
      const self = Object(this ?? refuseNothing())
      if (typeof change !== 'function') throw new TheTypeError('not a function')
      const out = madeBy(self)
      const { length } = self
      let at = 0
      for (let i = 0; i < length; i++) {
        if (!(i in self)) continue
        const item = apply(change, by, [self[i], i, self])
        if (isArray(item)) at = flatten(out, at, item, 0)
        else append(out, at++, item)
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
        pay(BASE + size * 40)
        return apply(original, this, args)
      }
      const out = madeBy(this)
      for (const part of parts) {
        const spread = isObject(part) ? part[isConcatSpreadable] : false
        if (spread === undefined ? isArray(part) : spread) {
          const start = out.length
          const { length } = part
          for (let i = 0; i < length; i++) if (i in part) append(out, start + i, part[i])
          out.length = start + length
        } else append(out, out.length, part)
      }
      return out
    })
  replaceAll(Array, ['isArray', 'prototype', species], reader(150))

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
      pay(sizeOf(item) * SEARCHED)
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
      pay(BASE + (isView(items) ? 0.5 : 200) * (+items?.length || 0))
      return apply(original, this, [items, at])
    })
  const views = ['set', 'at', 'with', 'subarray', 'values', 'keys', 'entries', iterator]
  replaceAll(bytes, views, (original, key) => {
    const isText = key === 'join' || key === 'toString' || key === 'toLocaleString'
    const rate = isText ? 60 : key === 'sort' || key === 'toSorted' ? 10 : 0.5
    return function (...args) {
      pay(BASE + (apply(lengthOf, this, []) + sizeOf(args[0])) * rate)
      return apply(original, this, args)
    }
  })
  const bufferSize = getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
  replaceAll(ArrayBuffer.prototype, [], (original) =>
    function (...args) {
      pay(BASE + apply(bufferSize, this, []) * 0.1)
      return apply(original, this, args)
    })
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
        pay(BASE + source.length * 300)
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
  const { has: setHas, keys: setKeys } = TheSet.prototype
  const sizeOfSet = (value) => {
    try {
      return apply(setSize, value, [])
    } catch {
      return undefined
    }
  }
  for (const name of ['isDisjointFrom', 'isSubsetOf', 'isSupersetOf', 'intersection', 'difference',
    'symmetricDifference', 'union']) {
    replace(TheSet.prototype, name, (original) =>
      function (other) {
        const size = isObject(other) && !isProxy(other) ? sizeOfSet(other) : undefined
        pay(BASE + ((sizeOfSet(this) ?? 0) + (size ?? 0)) * 300)
        const isPlain = size !== undefined && other.has === setHas && other.keys === setKeys
        if (isPlain || !isObject(other)) return apply(original, this, [other])
        // What is not a plain set gives its items as it likes, so each of them is a step.
        const { size: said, has, keys } = other
        const asked = typeof has === 'function' ? (item) => apply(has, other, [item]) : has
        const given = typeof keys === 'function'
          ? () => {
              const items = apply(keys, other, [])
              if (!isObject(items)) return items
              const { next } = items
              return {
                next: () => apply(next, items, []),
                return: () => (items.return === undefined ? {} : items.return()),
              }
            }
          : keys
        return apply(original, this, [{ size: said, has: asked, keys: given }])
      })
  }
  /** Of one item that is passed over. */
  const PER_STEP = 20
  const steppers = Iterator.prototype
  replace(steppers, 'drop', (original) =>
    function (count) {
      const left = +count
      pay(BASE + left * PER_STEP)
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
  /** Of one property, for the functions that give an array of them, and those that change them. */
  const listed = { keys: 80, values: 150, entries: 400, getOwnPropertyNames: 80,
    getOwnPropertySymbols: 80 }
  const changed = { defineProperties: 200, getOwnPropertyDescriptors: 400, assign: 150, seal: 150,
    freeze: 150, isSealed: 80, isFrozen: 80 }
  const lists = (rate) => (original) =>
    function (...args) {
      const result = apply(original, this, args)
      pay(BASE + result.length * rate)
      return result
    }
  for (const name of ownKeys(listed)) replace(Object, name, lists(listed[name]))
  for (const name of ownKeys(changed)) {
    replace(Object, name, (original) =>
      function (...args) {
        for (let i = 0; i < args.length; i++) {
          if (!isObject(args[i])) continue
          const count = isTrueArray(args[i]) ? args[i].length : ownKeys(args[i]).length
          pay(BASE + count * changed[name])
        }
        return apply(original, this, args)
      })
  }
  replace(Object, 'fromEntries', () =>
    function (source) {
      const out = {}
      for (const item of source) {
        if (!isObject(item)) throw new TheTypeError('not an object')
        defineProperty(out, item[0], {
          value: item[1],
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
      return out
    })
  replace(Reflect, 'ownKeys', lists(80))
})`

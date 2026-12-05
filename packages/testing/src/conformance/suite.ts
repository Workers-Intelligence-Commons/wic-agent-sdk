// What a conformance suite is, independent of any test runner: a list of named cases, each of which
// throws when the implementation breaks the port's contract.

export type ConformanceCase = { name: string; run: () => Promise<void> }
export type ConformanceSuite = { name: string; cases: readonly ConformanceCase[] }

/** The part of a test runner a suite needs; `bun:test`, Vitest and Jest all provide it. */
export type TestRunner = {
  describe: (name: string, body: () => void) => void
  test: (name: string, run: () => Promise<void>) => void
}

/** Registers every case of a suite with a test runner, for example `runSuite(suite, { describe, test })`. */
export function runSuite(suite: ConformanceSuite, runner: TestRunner): void {
  runner.describe(suite.name, () => {
    for (const c of suite.cases) runner.test(c.name, c.run)
  })
}

/** A broken contract, with what the case expected and what it got. */
export class ConformanceError extends Error {
  override name = 'ConformanceError'
}

export function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ConformanceError(message)
}

export function checkEqual(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (!deepEqual(actual, expected)) {
    throw new ConformanceError(`${message}\nexpected: ${e}\nactual:   ${a}`)
  }
}

/** Absent and `undefined` properties count as the same, as they do once stored as JSON. */
const defined = (o: object) =>
  Object.entries(o).filter(([, v]) => v !== undefined) as [string, unknown][]

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ea = defined(a)
  const eb = new Map(defined(b))
  return ea.length === eb.size && ea.every(([k, v]) => eb.has(k) && deepEqual(v, eb.get(k)))
}

/** Times of successive inputs, one second apart, from a fixed start: the suites read no clock. */
export function times(start = '2026-01-01T00:00:00.000Z'): () => string {
  let next = Date.parse(start)
  return () => {
    const at = new Date(next).toISOString()
    next += 1000
    return at
  }
}

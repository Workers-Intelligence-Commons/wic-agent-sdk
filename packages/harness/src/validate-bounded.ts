// The same check as `validate.ts`, for the calls of a script, in a time that does not depend on how
// the script writes them. The validator runs outside the script's engine, where nothing stops it,
// and three of its rules can take far longer than the size of what they read: it compares every two
// items of an array that may not repeat one, it searches a pattern again from each character, and
// its own pattern for the format `url` doubles its work with each character. What an application's
// own pattern costs stays its business: only the text it reads is limited here.

import { canonicalJson } from './ids.ts'
import type { JSONSchema } from './journal.ts'
import { inputErrors } from './validate.ts'

/** Comparisons, each counted with the size of the array, for an array that does repeat an item. */
const MAX_COMPARED = 5_000_000
/** The squares of the lengths of the texts that patterns read, over the calls of a script. */
const MAX_SEARCHED = 1_000_000_000
/** Every web address by its shape; it reads each character once. */
const WEB_ADDRESS = '^(?:[Hh][Tt][Tt][Pp][Ss]?|[Ff][Tt][Pp])://[^\\s/?#]+(?:[/?#][^\\s]*)?$'

/** Keywords whose value maps names of the application's own to schemas. */
const MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']
/** Keywords whose value is data, and not a schema. */
const DATA = ['enum', 'const', 'default', 'examples']

type Rules = Readonly<Record<string, unknown>>
const asRules = (value: unknown): Rules | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Rules)
    : undefined

/** Whether `found` holds for a schema or one inside it. */
function anyRule(schema: unknown, found: (rules: Rules) => boolean): boolean {
  if (Array.isArray(schema)) return schema.some((s) => anyRule(s, found))
  const rules = asRules(schema)
  if (!rules) return false
  if (found(rules)) return true
  return Object.entries(rules).some(([key, value]) => {
    if (DATA.includes(key)) return false
    if (!MAPS.includes(key)) return anyRule(value, found)
    return Object.values(asRules(value) ?? {}).some((s) => anyRule(s, found))
  })
}

/** The schema with `change` made to it and to each one inside it. */
function changeRules(schema: unknown, change: (rules: Rules) => Rules): unknown {
  if (Array.isArray(schema)) return schema.map((s) => changeRules(s, change))
  const rules = asRules(schema)
  if (!rules) return schema
  const inside = Object.entries(rules).map(([key, value]) => {
    if (DATA.includes(key)) return [key, value]
    const map = MAPS.includes(key) ? asRules(value) : undefined
    if (!map) return [key, changeRules(value, change)]
    const changed = Object.entries(map).map(([name, s]) => [name, changeRules(s, change)])
    return [key, Object.fromEntries(changed)]
  })
  return change(Object.fromEntries(inside) as Rules)
}

const isUnique = (rules: Rules) => rules['uniqueItems'] === true
function withoutUnique(rules: Rules): Rules {
  const { uniqueItems: _, ...others } = rules
  return others
}
const isWebAddress = (rules: Rules) => rules['format'] === 'url'
const hasPattern = (rules: Rules) =>
  rules['pattern'] !== undefined ||
  rules['patternProperties'] !== undefined ||
  rules['format'] !== undefined

/** Visits a value and every one inside it. */
function visit(value: unknown, each: (value: unknown) => void) {
  each(value)
  if (typeof value !== 'object' || value === null) return
  for (const inside of Object.values(value)) visit(inside, each)
}

const allSearched = (value: unknown): number => {
  let sum = 0
  visit(value, (inside) => {
    if (typeof inside === 'string') sum += inside.length ** 2
    else if (typeof inside === 'object' && inside !== null && !Array.isArray(inside)) {
      for (const key of Object.keys(inside)) sum += key.length ** 2
    }
  })
  return sum
}

/** The squares of the lengths of the texts that the patterns of a schema can read. */
function searched(schema: unknown, value: unknown): number {
  const rules = asRules(schema)
  if (!rules || !anyRule(rules, hasPattern)) return 0
  // Only the plain path from an object to its properties is followed: any other rule may apply its
  // patterns to the whole of the value.
  const { properties, $defs: _, definitions: _old, ...others } = rules
  const reachesRoot = anyRule(
    rules,
    (r) => r['$ref'] !== undefined || r['$dynamicRef'] !== undefined,
  )
  if (reachesRoot || anyRule(others, hasPattern)) return allSearched(value)
  const known = asRules(properties) ?? {}
  return Object.entries(asRules(value) ?? {}).reduce(
    (sum, [name, inside]) =>
      Object.hasOwn(known, name) ? sum + searched(known[name], inside) : sum,
    0,
  )
}

/**
 * Why `input` does not match `schema`, or is too long to be checked, worded for the model.
 * `earlier` holds the inputs the same script already gave to the same tool.
 */
export function boundedInputErrors(
  schema: JSONSchema,
  input: unknown,
  earlier: readonly unknown[],
): string | undefined {
  let bounded: unknown = schema
  if (anyRule(schema, isUnique)) {
    let repeats = false
    let compared = 0
    visit(input, (inside) => {
      if (!Array.isArray(inside)) return
      const items = inside.map(canonicalJson)
      if (new Set(items).size === items.length) return
      repeats = true
      compared += items.length * items.reduce((sum, item) => sum + item.length, 0)
    })
    if (compared > MAX_COMPARED) {
      return 'The input holds a long array in which an item is repeated, where the schema of the tool does not allow it everywhere. Remove what is repeated.'
    }
    // Where nothing is repeated, the rule holds everywhere, and there is nothing to compare.
    if (!repeats) bounded = changeRules(bounded, withoutUnique)
  }
  const texts = [...earlier, input].reduce<number>((sum, i) => sum + searched(schema, i), 0)
  if (texts > MAX_SEARCHED) {
    return 'The texts this script gave to this tool are too long to be checked against the patterns of its schema. Send shorter ones, or use several scripts.'
  }
  if (anyRule(schema, isWebAddress)) {
    bounded = changeRules(bounded, (rules) => {
      if (!isWebAddress(rules)) return rules
      const { format: _, allOf, ...others } = rules
      return {
        ...others,
        allOf: [...(Array.isArray(allOf) ? allOf : []), { pattern: WEB_ADDRESS }],
      }
    })
  }
  return inputErrors(bounded as JSONSchema, input)
}

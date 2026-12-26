// The same check as `validate.ts`, for the calls of a script, in a time that does not depend on how
// the script writes them. The validator runs outside the script's engine, where nothing stops it,
// and three of its rules can take far longer than the size of what they read: it compares every two
// items of an array that may not repeat one, it searches a pattern again from each character, and
// its own pattern for the format `url` doubles its work with each character. Only the data these
// rules read is counted, so that valid data is not refused for what lies beside it. What an
// application's own pattern costs stays its business: only the text it reads is limited here.

import { dereference, type Schema } from '@cfworker/json-schema'

import { canonicalJson } from './ids.ts'
import type { JSONSchema } from './journal.ts'
import { inputErrors } from './validate.ts'

/** Comparisons, each counted with the size of the array, for an array that does repeat an item. */
const MAX_COMPARED = 5_000_000
/**
 * The squares of the lengths of the texts that patterns read, over the calls of a script to a tool:
 * a few seconds of search in all. The longest input a script may send by default stays below it.
 */
const MAX_SEARCHED = 5_000_000_000

/**
 * The validator's own pattern for the format `url`, which accepts the same texts and reads each
 * character a few times at most: a label can be read in one way only, and a space is found first.
 */
const LETTER = 'a-zA-Z\\u{a1}-\\u{ffff}'
const LABEL = `[${LETTER}0-9]+(?:-[${LETTER}0-9]+)*`
const WEB_ADDRESS = [
  '^(?=\\S+$)(?:[Hh][Tt][Tt][Pp][Ss\\u{17f}]?|[Ff][Tt][Pp])://(?:\\S+@)?(?:',
  '(?!10(?:\\.\\d{1,3}){3})(?!127(?:\\.\\d{1,3}){3})(?!169\\.254(?:\\.\\d{1,3}){2})',
  '(?!192\\.168(?:\\.\\d{1,3}){2})(?!172\\.(?:1[6-9]|2\\d|3[0-1])(?:\\.\\d{1,3}){2})',
  '(?:[1-9]\\d?|1\\d\\d|2[01]\\d|22[0-3])(?:\\.(?:1?\\d{1,2}|2[0-4]\\d|25[0-5])){2}',
  '(?:\\.(?:[1-9]\\d?|1\\d\\d|2[0-4]\\d|25[0-4]))',
  `|${LABEL}(?:\\.${LABEL})*\\.[${LETTER}]{2,})(?::\\d{2,5})?(?:/\\S*)?$`,
].join('')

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

/**
 * Whether a pattern can read a text again from each of its characters. One without a part that
 * repeats, or tied to the start with a single such part, reads it a few times at most.
 */
function isCostly(pattern: string): boolean {
  const plain = pattern.replace(/\\./gsu, 'x').replace(/\[[^\]]*\]/gu, 'x')
  const repeated = plain.match(/[*+]|\{\d+,(?:\d{3,})?\}/gu)?.length ?? 0
  return repeated > 1 || (repeated === 1 && (!plain.startsWith('^') || plain.includes('|')))
}
const hasPattern = (rules: Rules) =>
  (typeof rules['pattern'] === 'string' && isCostly(rules['pattern'])) ||
  Object.keys(asRules(rules['patternProperties']) ?? {}).some(isCostly)

/** Keywords whose schemas apply to the value itself, then to each of its items or properties. */
const HERE = ['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']
const HERE_BY_NAME = ['dependentSchemas', 'dependencies']
const EACH_ITEM = ['items', 'additionalItems', 'unevaluatedItems', 'contains']
const EACH_PROPERTY = ['additionalProperties', 'unevaluatedProperties']

/** What the costly rules of a schema read in a value. */
type Read = {
  /** The squares of the lengths of the texts that patterns read. */
  searched: number
  /** The arrays that may not repeat an item. */
  unique: Set<readonly unknown[]>
}

/** Follows a schema through a value, as the validator does, and notes what is costly to read. */
function readBy(schema: JSONSchema, value: unknown): Read {
  const read: Read = { searched: 0, unique: new Set() }
  // The addresses of the schemas that `$ref` names.
  const known = dereference(schema as Schema) as Readonly<Record<string, unknown>>
  const followed = new Map<Rules, Set<object>>()
  const square = (text: string, pattern: unknown) => {
    if (typeof pattern === 'string' && isCostly(pattern)) read.searched += text.length ** 2
  }

  /** `through` holds the schemas that led here without going into the value. */
  function follow(at: unknown, inside: unknown, through: readonly Rules[] = []) {
    const rules = asRules(at)
    if (!rules || through.includes(rules)) return
    if (typeof inside === 'object' && inside !== null) {
      const before = followed.get(rules) ?? new Set()
      if (before.has(inside)) return
      followed.set(rules, before.add(inside))
    }
    const path = [...through, rules]
    const here = (next: unknown) => follow(next, inside, path)

    if (rules['$ref'] !== undefined) {
      here(known[String(rules['__absolute_ref__'] ?? rules['$ref'])])
    }
    if (rules['$recursiveRef'] !== undefined) {
      here(schema)
      here(known[String(rules['__absolute_recursive_ref__'])])
    }
    for (const key of HERE) {
      const next = rules[key]
      if (Array.isArray(next)) next.forEach(here)
      else here(next)
    }
    for (const key of HERE_BY_NAME) Object.values(asRules(rules[key]) ?? {}).forEach(here)

    if (typeof inside === 'string') square(inside, rules['pattern'])
    else if (Array.isArray(inside)) {
      if (rules['uniqueItems'] === true) read.unique.add(inside)
      const byPlace = [rules['prefixItems'], rules['items']].find(Array.isArray) ?? []
      inside.forEach((item, i) => {
        follow(byPlace[i], item)
        for (const key of EACH_ITEM) follow(rules[key], item)
      })
    } else if (typeof inside === 'object' && inside !== null) {
      const properties = asRules(rules['properties']) ?? {}
      const patterns = Object.entries(asRules(rules['patternProperties']) ?? {})
      for (const [name, item] of Object.entries(inside)) {
        follow(rules['propertyNames'], name)
        const isKnown = Object.hasOwn(properties, name)
        if (isKnown) follow(properties[name], item)
        for (const [pattern, next] of patterns) {
          square(name, pattern)
          if (read.searched > MAX_SEARCHED) return
          if (new RegExp(pattern, 'u').test(name)) follow(next, item)
        }
        if (!isKnown) for (const key of EACH_PROPERTY) follow(rules[key], item)
      }
    }
  }
  follow(schema, value)
  return read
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
    for (const array of readBy(schema, input).unique) {
      const items = array.map(canonicalJson)
      repeats ||= new Set(items).size < items.length
      compared += items.length * items.reduce((sum, item) => sum + item.length, 0)
    }
    if (repeats && compared > MAX_COMPARED) {
      return 'The input holds a long array in which an item is repeated, where the schema of the tool does not allow it everywhere. Remove what is repeated.'
    }
    // Where nothing is repeated, the rule holds everywhere, and there is nothing to compare.
    if (!repeats) bounded = changeRules(bounded, withoutUnique)
  }
  const texts = anyRule(schema, hasPattern)
    ? [...earlier, input].reduce<number>((sum, i) => sum + readBy(schema, i).searched, 0)
    : 0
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

// Checks a call's input against its tool's input schema, before the call reaches the permissions
// port or the tool. The validator interprets the schema without generating code, so it runs on
// Cloudflare Workers, where `eval` is refused.

import { type Schema, type SchemaDraft, Validator } from '@cfworker/json-schema'

import type { JSONSchema } from './journal.ts'

/** Errors listed to the model, so one bad call cannot fill its context. */
const MAX_ERRORS = 5

function draftOf(schema: JSONSchema): SchemaDraft {
  const declared = typeof schema === 'object' ? String(schema['$schema'] ?? '') : ''
  if (declared.includes('draft-04')) return '4'
  if (declared.includes('draft-07') || declared.includes('draft-06')) return '7'
  if (declared.includes('2019-09')) return '2019-09'
  return '2020-12'
}

/** Why `input` does not match `schema`, worded for the model; undefined when it matches. */
export function inputErrors(schema: JSONSchema, input: unknown): string | undefined {
  if (typeof input === 'string') {
    return 'The input is not a JSON object. Send the arguments as a JSON object.'
  }
  const result = new Validator(schema as Schema | boolean, draftOf(schema), false).validate(input)
  if (result.valid) return undefined
  // The last units are the most precise: the first ones only say that a parent keyword failed.
  const lines = result.errors
    .filter((e) => e.keyword !== 'properties' && e.keyword !== 'allOf')
    .slice(-MAX_ERRORS)
    .map((e) => `${e.instanceLocation === '#' ? 'input' : e.instanceLocation}: ${e.error}`)
  const detail = lines.length > 0 ? lines : result.errors.slice(0, MAX_ERRORS).map((e) => e.error)
  return `The input does not match the tool's schema.\n${detail.join('\n')}`
}

// A permissions port built from rules. The first rule that matches a call answers it; when none
// matches, `otherwise` does. The rules are plain data, so an application can store them, show them
// and let the person edit them.

import { Effect } from 'effect'

import type { CallMode, PermissionAnswer, Trust } from '../journal.ts'
import type { PermissionRequest, PermissionsPort } from '../ports.ts'
import type { ToolAnnotations } from '../tools.ts'

/**
 * What a rule matches. Every field given must match, and a rule with no field matches every call.
 * A list matches when any of its values does.
 */
export type RuleMatch = {
  /** Tool names, where `*` stands for any run of characters, as in `notion__*`. */
  tool?: string | readonly string[]
  /** Each annotation given must have this value; an absent annotation never matches. */
  annotations?: Partial<ToolAnnotations>
  /** Each key given must hold an equal value in the tool's metadata. */
  meta?: Readonly<Record<string, unknown>>
  /**
   * Each key given must hold an equal value in the call's input; a nested object matches the same
   * way, key by key.
   */
  input?: Readonly<Record<string, unknown>>
  /** The conversation that makes the call. */
  conversation?: string | readonly string[]
  /** The trust of what triggered the turn. */
  trust?: Trust | readonly Trust[]
  mode?: CallMode
}

export type RuleAnswer =
  | { answer: 'allow' }
  | { answer: 'deny'; reason: string }
  | { answer: 'pending' }

export type PermissionRule = RuleMatch &
  RuleAnswer & {
    /** Recorded as who decided, so the journal says which rule answered. */
    name?: string
  }

export type RulesOptions = {
  rules: readonly PermissionRule[]
  /** The answer when no rule matches. */
  otherwise: RuleAnswer
  /** Recorded as who decided when the answering rule has no name. Default `rules`. */
  decidedBy?: string
}

const asList = <T>(value: T | readonly T[]): readonly T[] =>
  Array.isArray(value) ? (value as readonly T[]) : [value as T]

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')

function nameMatches(pattern: string, name: string): boolean {
  if (!pattern.includes('*')) return pattern === name
  return new RegExp(`^${pattern.split('*').map(escape).join('.*')}$`, 'u').test(name)
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((k) =>
    equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  )
}

/** Every key of `pattern` holds an equal value in `value`; nested plain objects match key by key. */
function contains(value: unknown, pattern: Readonly<Record<string, unknown>>): boolean {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return Object.entries(pattern).every(([key, expected]) => {
    const actual = record[key]
    if (typeof expected === 'object' && expected !== null && !Array.isArray(expected)) {
      return contains(actual, expected as Record<string, unknown>)
    }
    return equal(actual, expected)
  })
}

/** Whether a rule matches a call. */
export function ruleMatches(rule: RuleMatch, request: PermissionRequest): boolean {
  if (rule.tool !== undefined && !asList(rule.tool).some((p) => nameMatches(p, request.tool))) {
    return false
  }
  if (rule.annotations !== undefined) {
    const declared = request.annotations as Record<string, unknown>
    if (!Object.entries(rule.annotations).every(([k, v]) => declared[k] === v)) return false
  }
  if (rule.meta !== undefined && !contains(request.meta, rule.meta)) return false
  if (rule.input !== undefined && !contains(request.input, rule.input)) return false
  if (
    rule.conversation !== undefined &&
    !asList(rule.conversation).includes(request.conversationId)
  ) {
    return false
  }
  if (rule.trust !== undefined && !asList(rule.trust).includes(request.trust)) return false
  if (rule.mode !== undefined && rule.mode !== request.mode) return false
  return true
}

/** The answer the rules give a call. Pure: the same rules and call give the same answer. */
export function decidePermission(
  options: RulesOptions,
  request: PermissionRequest,
): PermissionAnswer {
  const rule = options.rules.find((r) => ruleMatches(r, request))
  const answer: RuleAnswer = rule ?? options.otherwise
  const decidedBy = rule?.name ?? options.decidedBy ?? 'rules'
  switch (answer.answer) {
    case 'allow':
      return { answer: 'allow', decidedBy }
    case 'deny':
      return { answer: 'deny', reason: answer.reason, decidedBy }
    case 'pending':
      return { answer: 'pending', decidedBy }
  }
}

/**
 * The permissions port answered by rules. In the private free-text mode, `say` is a call like any
 * other, so the rules must allow it for the agent to speak without waiting.
 */
export function rulesPermissions(options: RulesOptions): PermissionsPort {
  return { check: (request) => Effect.succeed(decidePermission(options, request)) }
}

// Instructions from files: skills in the open Agent Skills format (https://agentskills.io) and
// AGENTS.md files (https://agents.md). The application gives the locations and a function that
// reads a file; this part parses each `SKILL.md`, writes the list the model gets (name and
// description only), serves the tool that loads a skill when the task matches it, and gathers the
// AGENTS.md files into instructions. It never touches a file system itself.

import { Data, Effect } from 'effect'
import { parse } from 'yaml'

import { ToolFailed } from '../failures.ts'
import type { Part } from '../journal.ts'
import type { ToolsPort } from '../ports.ts'
import type { ToolSpec } from '../tools.ts'

export type SkillDescriptor = {
  name: string
  description: string
  /** Folder of the skill, as the application's read function understands it. */
  location: string
  license?: string
  compatibility?: string
  metadata?: Record<string, string>
  allowedTools?: string[]
}

/** Reads a file for the application: a local path, an address or a storage key. */
export type ReadFile = (path: string) => Promise<string>

/** A `SKILL.md` that breaks the Agent Skills format, or two skills with the same name. */
export class SkillFormatInvalid extends Data.TaggedError('SkillFormatInvalid')<{
  location: string
  message: string
}> {}

/** The application's read function failed. */
export class SkillReadFailed extends Data.TaggedError('SkillReadFailed')<{
  path: string
  cause: unknown
}> {}

export type SkillsFailure = SkillFormatInvalid | SkillReadFailed

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u

const lastSegment = (location: string) => location.replace(/\/+$/u, '').split('/').at(-1) ?? ''

const join = (location: string, file: string) => `${location.replace(/\/+$/u, '')}/${file}`

/** Splits the YAML header from the body and checks the fields of the Agent Skills format. */
export function parseSkill(
  text: string,
  location: string,
): { descriptor: SkillDescriptor; body: string } | SkillFormatInvalid {
  const fail = (message: string) => new SkillFormatInvalid({ location, message })
  const source = text.replace(/^﻿/u, '').replace(/\r\n/gu, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/u.exec(source)
  if (!match) return fail('SKILL.md has no YAML header')
  let header: unknown
  try {
    header = parse(match[1] ?? '')
  } catch (error) {
    return fail(
      `unreadable YAML header (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    return fail('the YAML header must be an object')
  }
  const h = header as Record<string, unknown>

  const name = h['name']
  if (typeof name !== 'string' || name.length < 1 || name.length > 64 || !NAME.test(name)) {
    return fail('`name` must be 1 to 64 characters: lowercase letters, digits and single hyphens')
  }
  if (name !== lastSegment(location)) {
    return fail(`\`name\` (${name}) must be the name of the folder (${lastSegment(location)})`)
  }
  const description = h['description']
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) {
    return fail('`description` must be 1 to 1024 characters')
  }
  const descriptor: SkillDescriptor = { name, description: description.trim(), location }
  if (typeof h['license'] === 'string') descriptor.license = h['license']
  const compatibility = h['compatibility']
  if (compatibility !== undefined) {
    if (typeof compatibility !== 'string' || compatibility.length > 500) {
      return fail('`compatibility` must be at most 500 characters')
    }
    descriptor.compatibility = compatibility
  }
  const metadata = h['metadata']
  if (metadata !== undefined) {
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      Object.values(metadata).some((v) => typeof v !== 'string')
    ) {
      return fail('`metadata` must map keys to texts')
    }
    descriptor.metadata = metadata as Record<string, string>
  }
  const allowed = h['allowed-tools']
  if (allowed !== undefined) {
    if (typeof allowed !== 'string')
      return fail('`allowed-tools` must be a list separated by spaces')
    descriptor.allowedTools = allowed.split(/\s+/u).filter(Boolean)
  }
  return { descriptor, body: (match[2] ?? '').trim() }
}

const readWith = (read: ReadFile, path: string) =>
  Effect.tryPromise({
    try: () => read(path),
    catch: (cause) => new SkillReadFailed({ path, cause }),
  })

const parsed = (text: string, location: string) => {
  const result = parseSkill(text, location)
  return result instanceof SkillFormatInvalid ? Effect.fail(result) : Effect.succeed(result)
}

/** Reads the header of each skill. It never throws: a failure comes back as its value. */
export function loadSkills(
  locations: readonly string[],
  read: ReadFile,
): Promise<SkillDescriptor[] | SkillsFailure> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const skills = yield* Effect.forEach(
        locations,
        (location) =>
          Effect.flatMap(readWith(read, join(location, 'SKILL.md')), (text) =>
            Effect.map(parsed(text, location), (p) => p.descriptor),
          ),
        { concurrency: 'unbounded' },
      )
      const seen = new Set<string>()
      for (const skill of skills) {
        if (seen.has(skill.name)) {
          return yield* new SkillFormatInvalid({
            location: skill.location,
            message: `skill ${skill.name} is given twice`,
          })
        }
        seen.add(skill.name)
      }
      return skills
    }).pipe(Effect.catch((failure) => Effect.succeed(failure))),
  )
}

export const LOAD_SKILL_TOOL = 'load_skill'

/** The list the model gets: the name and description of each skill, nothing else. */
export function skillsInstructions(skills: readonly SkillDescriptor[]): string {
  if (skills.length === 0) return ''
  return [
    'Available skills. When the task matches the description of a skill, load its instructions ' +
      `with the \`${LOAD_SKILL_TOOL}\` tool before acting; the files it links to load with the ` +
      'same tool and its `file` argument.',
    ...skills.map((s) => `- ${s.name}: ${s.description}`),
  ].join('\n')
}

/** A path inside the skill folder: relative, and never going up. */
function insideSkill(file: string): boolean {
  const segments = file.split('/')
  return !(
    file.startsWith('/') ||
    /^[a-zA-Z]:/u.test(file) ||
    file.includes('\\') ||
    segments.some((s) => s === '..' || s === '')
  )
}

const done = (t: string, isError = false) => ({
  type: 'done' as const,
  output: [{ type: 'text', text: t }] satisfies Part[],
  ...(isError ? { isError: true } : {}),
})

/** What `createHarness` takes as `skills`: the list for the instructions, and the loading tool. */
export type SkillsKit = { instructions: string; tools: ToolsPort }

/**
 * The instructions and the loading tool for a set of skills. The full `SKILL.md` is read only when
 * the model loads the skill, and a linked file only when the model asks for it.
 */
export function skillsKit(skills: readonly SkillDescriptor[], read: ReadFile): SkillsKit {
  const byName = new Map(skills.map((s) => [s.name, s]))
  const spec: ToolSpec = {
    name: LOAD_SKILL_TOOL,
    description: 'Loads the full instructions of a skill, or a file of its folder with `file`.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', enum: skills.map((s) => s.name) },
        file: { type: 'string', description: 'Path relative to the skill folder.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    modes: ['awaited'],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }
  const readOrFail = (path: string) =>
    readWith(read, path).pipe(
      Effect.mapError(
        (failure) =>
          new ToolFailed({
            message: `could not read ${failure.path}: ${failure.cause instanceof Error ? failure.cause.message : String(failure.cause)}`,
          }),
      ),
    )
  return {
    instructions: skillsInstructions(skills),
    tools: {
      list: () => Effect.succeed(skills.length === 0 ? [] : [spec]),
      run: (request) =>
        Effect.gen(function* () {
          const { name, file } = (request.input ?? {}) as { name?: unknown; file?: unknown }
          const skill = typeof name === 'string' ? byName.get(name) : undefined
          if (!skill) return done(`There is no skill named ${String(name)}.`, true)
          if (file !== undefined) {
            if (typeof file !== 'string' || !insideSkill(file)) {
              return done('`file` must be a path inside the skill folder, without "..".', true)
            }
            return done(yield* readOrFail(join(skill.location, file)))
          }
          const result = parseSkill(
            yield* readOrFail(join(skill.location, 'SKILL.md')),
            skill.location,
          )
          if (result instanceof SkillFormatInvalid) {
            return done(`The skill ${skill.name} is malformed: ${result.message}`, true)
          }
          return done(result.body)
        }),
    },
  }
}

/**
 * The AGENTS.md files of `folders`, gathered into text for the instructions of a conversation.
 * `folders` go from the outermost to the innermost, such as a repository root and then the folder
 * an agent works in, and each must hold an AGENTS.md; the text tells the model that the deeper file
 * wins where two disagree, as the AGENTS.md format says. It never throws: a failed read comes back
 * as its value.
 */
export function agentsInstructions(
  folders: readonly string[],
  read: ReadFile,
): Promise<string | SkillReadFailed> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const files = yield* Effect.forEach(
        folders,
        (folder) =>
          Effect.map(readWith(read, join(folder, 'AGENTS.md')), (text) => ({ folder, text })),
        { concurrency: 'unbounded' },
      )
      const kept = files.filter((f) => f.text.trim() !== '')
      if (kept.length === 0) return ''
      return [
        'Instructions from AGENTS.md files. Each one applies to its folder and everything below it; ' +
          'where two disagree, the one in the deeper folder wins.',
        ...kept.map((f) => `## AGENTS.md in ${f.folder}\n\n${f.text.trim()}`),
      ].join('\n\n')
    }).pipe(Effect.catch((failure) => Effect.succeed(failure))),
  )
}

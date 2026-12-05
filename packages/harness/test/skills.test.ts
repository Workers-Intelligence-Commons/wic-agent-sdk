import { describe, expect, test } from 'bun:test'
import { Effect, Stream } from 'effect'

import {
  type AssistantPart,
  createHarness,
  memoryJournal,
  type ModelRequest,
  permissionsFromPromise,
  toolsFromPromise,
} from '@workers-intelligence-commons/harness'
import {
  agentsInstructions,
  loadSkills,
  parseSkill,
  SkillFormatInvalid,
  SkillReadFailed,
  skillsKit,
} from '@workers-intelligence-commons/harness/skills'
import { runSuite, toolsConformance } from '@workers-intelligence-commons/testing'

const files: Record<string, string> = {
  'skills/pdf-forms/SKILL.md': [
    '---',
    'name: pdf-forms',
    'description: >',
    '  Fills in PDF forms.',
    '  Use when the person provides a PDF to complete.',
    'license: MIT',
    'allowed-tools: read_file bash',
    'metadata:',
    '  author: wic',
    '---',
    '',
    '# Forms',
    '',
    'Read `reference/fields.md` before starting.',
  ].join('\r\n'),
  'skills/pdf-forms/reference/fields.md': 'List of the fields.',
}

const read = async (path: string) => {
  const text = files[path]
  if (text === undefined) throw new Error(`absent: ${path}`)
  return text
}

const run = (kit: ReturnType<typeof skillsKit>, input: unknown) =>
  Effect.runPromise(
    kit.tools
      .run({
        conversationId: 'c1',
        callId: 'k',
        tool: 'load_skill',
        input,
        mode: 'awaited',
        at: '',
      })
      .pipe(Effect.catch((failure) => Effect.succeed(failure))),
  )

describe('parseSkill', () => {
  test('reads the header and the body of a SKILL.md', () => {
    expect(parseSkill(files['skills/pdf-forms/SKILL.md'] as string, 'skills/pdf-forms')).toEqual({
      descriptor: {
        name: 'pdf-forms',
        description: 'Fills in PDF forms. Use when the person provides a PDF to complete.',
        location: 'skills/pdf-forms',
        license: 'MIT',
        metadata: { author: 'wic' },
        allowedTools: ['read_file', 'bash'],
      },
      body: '# Forms\n\nRead `reference/fields.md` before starting.',
    })
  })

  test('returns a name that does not match the folder as a failure value', () => {
    const result = parseSkill('---\nname: other\ndescription: x\n---\n', 'skills/pdf-forms')
    expect(result).toBeInstanceOf(SkillFormatInvalid)
  })
})

describe('skillsKit', () => {
  test('gives only name and description, then loads the skill and its files on demand', async () => {
    const skills = await loadSkills(['skills/pdf-forms'], read)
    if (!Array.isArray(skills)) throw new Error('load failed')
    const kit = skillsKit(skills, read)
    expect(kit.instructions).toContain('- pdf-forms: Fills in PDF forms.')
    expect(kit.instructions).not.toContain('# Forms')
    expect(await run(kit, { name: 'pdf-forms' })).toEqual({
      type: 'done',
      output: [{ type: 'text', text: '# Forms\n\nRead `reference/fields.md` before starting.' }],
    })
    expect(await run(kit, { name: 'pdf-forms', file: 'reference/fields.md' })).toEqual({
      type: 'done',
      output: [{ type: 'text', text: 'List of the fields.' }],
    })
  })

  test('refuses a file outside the skill folder, and an unknown skill, as error results', async () => {
    const kit = skillsKit(
      [{ name: 'pdf-forms', description: 'd', location: 'skills/pdf-forms' }],
      read,
    )
    expect(await run(kit, { name: 'pdf-forms', file: '../../secret' })).toMatchObject({
      isError: true,
    })
    expect(await run(kit, { name: 'nope' })).toMatchObject({ isError: true })
  })

  test('a read that fails is a tool failure, and a missing skill a load failure', async () => {
    const kit = skillsKit([{ name: 'gone', description: 'd', location: 'skills/gone' }], read)
    expect(await run(kit, { name: 'gone' })).toMatchObject({ _tag: 'ToolFailed' })
    expect(await loadSkills(['skills/gone'], read)).toBeInstanceOf(SkillReadFailed)
  })

  test('createHarness puts the list after the instructions and serves the loading tool', async () => {
    const skills = await loadSkills(['skills/pdf-forms'], read)
    if (!Array.isArray(skills)) throw new Error('load failed')
    const requests: ModelRequest[] = []
    const answers: AssistantPart[][] = [
      [{ type: 'tool_call', callId: 'k1', tool: 'load_skill', input: { name: 'pdf-forms' } }],
      [{ type: 'text', text: 'Done' }],
    ]
    const journal = memoryJournal()
    const harness = createHarness({
      instructions: 'Be brief.',
      skills: skillsKit(skills, read),
      model: {
        contextSize: 100_000,
        reasoningLevels: [],
        stream: (request) => {
          requests.push(request)
          const parts = answers[requests.length - 1] ?? []
          return Stream.fromIterable(parts.map((part) => ({ type: 'part' as const, part })))
        },
      },
      tools: toolsFromPromise({ list: () => [], run: async () => ({ type: 'done', output: [] }) }),
      permissions: permissionsFromPromise({
        check: () => ({ answer: 'allow', decidedBy: 'test' }),
      }),
      journal,
    })
    const input = { type: 'message' as const, parts: [], at: '2026-01-01T00:00:00.000Z' }
    for await (const _ of harness.send('c1', input));
    expect(requests[0]?.instructions).toStartWith('Be brief.\n\nAvailable skills.')
    expect(requests[0]?.tools.map((t) => t.name)).toEqual(['load_skill'])
    const result = journal.items('c1').find((i) => i.kind === 'tool_result')
    expect(result).toMatchObject({ output: [{ text: expect.stringContaining('# Forms') }] })
  })
})

runSuite(
  toolsConformance('skillsKit', () => ({
    tools: skillsKit(
      [{ name: 'pdf-forms', description: 'Fills in PDF forms.', location: 'skills/pdf-forms' }],
      read,
    ).tools,
    call: { tool: 'load_skill', input: { name: 'pdf-forms' } },
  })),
  { describe, test },
)

describe('AGENTS.md', () => {
  const tree: Record<string, string> = {
    'repo/AGENTS.md': 'Use Bun.\n',
    'repo/app/AGENTS.md': 'Run the app tests.',
    'repo/empty/AGENTS.md': '  \n',
  }
  const readTree = async (path: string) => {
    const text = tree[path]
    if (text === undefined) throw new Error(`no file ${path}`)
    return text
  }

  test('gathers the files from the outermost folder to the innermost, the deeper one winning', async () => {
    const text = await agentsInstructions(['repo', 'repo/empty', 'repo/app/'], readTree)
    expect(text).toBe(
      [
        'Instructions from AGENTS.md files. Each one applies to its folder and everything below it; where two disagree, the one in the deeper folder wins.',
        '## AGENTS.md in repo\n\nUse Bun.',
        '## AGENTS.md in repo/app/\n\nRun the app tests.',
      ].join('\n\n'),
    )
  })

  test('gives no text without a file, and a failed read as its value', async () => {
    expect(await agentsInstructions([], readTree)).toBe('')
    expect(await agentsInstructions(['repo/empty'], readTree)).toBe('')
    const failed = await agentsInstructions(['elsewhere'], readTree)
    expect(failed).toBeInstanceOf(SkillReadFailed)
    expect(failed).toMatchObject({ path: 'elsewhere/AGENTS.md' })
  })
})

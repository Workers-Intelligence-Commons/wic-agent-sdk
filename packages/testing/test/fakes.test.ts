// The fakes through the harness's public entry point, as an application's tests use them.

import { expect, test } from 'bun:test'
import {
  createHarness,
  type HarnessEvent,
  type InputBody,
  memoryJournal,
  type SendFailed,
} from '@workers-intelligence-commons/harness'
import { isLoremModel, loremModel } from '@workers-intelligence-commons/testing/lorem'
import {
  callTool,
  echoTool,
  fakePermissions,
  fakeTools,
  jobTool,
  reply,
  scriptedModel,
} from '@workers-intelligence-commons/testing'

const hello: InputBody = { type: 'message', parts: [{ type: 'text', text: 'Hello' }] }

async function collect(events: AsyncIterable<HarnessEvent | SendFailed>) {
  const out: (HarnessEvent | SendFailed)[] = []
  for await (const event of events) out.push(event)
  return out
}

test('a scripted model streams its text, calls a tool, and sees the result', async () => {
  const model = scriptedModel((_request, n) =>
    n === 0 ? callTool('k1', 'echo', { text: 'hi' }) : reply('Said hi.'),
  )
  const tools = fakeTools()
  const permissions = fakePermissions()
  const harness = createHarness({ model, tools, permissions, journal: memoryJournal() })
  const events = await collect(harness.send('c1', { ...hello, at: '2026-01-01T00:00:00.000Z' }))
  expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
  expect(events.filter((e) => e.type === 'text_delta').map((e) => e.text)).toEqual(['Said', ' hi.'])
  expect(tools.runs.map((r) => [r.tool, r.input])).toEqual([['echo', { text: 'hi' }]])
  expect(permissions.requests.map((r) => r.annotations)).toEqual([{ readOnlyHint: true }])
  const result = model.requests[1]?.view.at(-1)
  expect(result).toMatchObject({ kind: 'tool_result', output: [{ type: 'text', text: 'hi' }] })
})

test('a background fake tool leaves the turn waiting for its outcome', async () => {
  const harness = createHarness({
    model: scriptedModel((_request, n) => (n === 0 ? callTool('k1', 'job') : reply('Started.'))),
    tools: fakeTools([{ spec: echoTool }, { spec: jobTool }]),
    permissions: fakePermissions(),
    journal: memoryJournal(),
  })
  const events = await collect(harness.send('c1', { ...hello, at: '2026-01-01T00:00:00.000Z' }))
  expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'waiting', callIds: ['k1'] } })
})

test('lorem-tools calls each tool once, then answers with lorem', async () => {
  expect(isLoremModel('lorem-tools')).toBe(true)
  const tools = fakeTools([{ spec: echoTool }])
  const harness = createHarness({
    model: loremModel('lorem-tools', { delayMs: 0 }),
    tools,
    permissions: fakePermissions(),
    journal: memoryJournal(),
  })
  const events = await collect(harness.send('c1', { ...hello, at: '2026-01-01T00:00:00.000Z' }))
  expect(events.at(-1)).toEqual({ type: 'final', final: { type: 'done' } })
  expect(tools.runs.map((r) => r.input)).toEqual([{ text: 'Lorem ipsum dolor sit amet.' }])
  const texts = events.flatMap((e) => (e.type === 'item' && e.item.kind === 'text' ? [e.item] : []))
  expect(texts.at(-1)?.text).toStartWith('Ut enim ad minim veniam')
})

import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { readArchiveStatus } from '../src/archive/status.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

it.each([
  ['a large line that also holds an email', { userEmail: 'someone@example.com' }],
  ['a large line with nothing to redact', {}],
])('keeps every tool a deferred-tools line names on %s', async (_, extra) => {
  const names = Array.from({ length: 900 }, (_, i) => `mcp__server${i % 7}__tool_number_${i}_with_a_long_name`)
  writeFileSync(file(), jsonl(prompt('a'),
    { type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: names, addedLines: names, ...extra } }, reply('a')))
  await buildArchive()
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  expect(result.files.get(file())?.mcpInventory).toEqual([...names].sort())
})

it.each([['a small line', 10], ['a large line', 60_000]])('keeps the shell command names as logged on %s', async (_, pad) => {
  const command = 'curl --token abc; cut -f1 x'
  const tool = { type: 'tool_use', id: 't1', name: 'Bash', input: { command } }
  writeFileSync(file(), jsonl(prompt('a'), reply('a', 5, '2026-04-10T09:01:00Z', [{ type: 'text', text: 'x'.repeat(pad) }, tool])))
  await buildArchive()
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  const calls = result.files.get(file())!.turns.flatMap(turn => turn.calls)
  expect(calls.flatMap(call => call.bashCommands)).toEqual(['curl', 'cut'])
})

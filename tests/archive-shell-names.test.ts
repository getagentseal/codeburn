import { expect, it } from 'vitest'
import { extractBashCommands } from '../src/bash-utils.js'
import { filterLine } from '../src/archive/filter.js'
import { parseApiCall, parseJsonlLine } from '../src/parser.js'

const commands = ['cut -d: -f1 /etc/passwd', 'curl --token abc; cut -f1 x', 'a@b.com cut -f1', 'echo hi | grep x@y.test)']

function line(command: string) {
  return Buffer.from(JSON.stringify({
    type: 'assistant', timestamp: '2026-04-10T09:00:00Z', uuid: 'a1', sessionId: 's',
    message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 2 }, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }] },
  }))
}

it('a stored line gives the shell command names the logged line gives', () => {
  for (const command of commands) {
    const raw = line(command)
    const stored = filterLine(raw, new Map())
    const want = parseApiCall(parseJsonlLine(raw)!)!.bashCommands
    const got = parseApiCall(parseJsonlLine(Buffer.from(stored.serialized!))!)!.bashCommands
    expect(got, command).toEqual(want)
  }
  expect(extractBashCommands(commands[2]!)).toEqual(['a@b.com'])
})

it('a stored session cache entry keeps its shell command names as logged', async () => {
  const { filterEntry } = await import('../src/archive/served.js')
  const names = ['a@b.com', 'git -c user.email="x@y.test" commit']
  const file = { turns: [{ userMessage: 'hi', calls: [{ bashCommands: names }] }] }
  const { parsed } = filterEntry({ entry: 'e', file } as never)
  expect((parsed as { file: typeof file }).file.turns[0]!.calls[0]!.bashCommands).toEqual(names)
})

// Claude logs the schema fixtures were built from. Phase 1 was built, phase 2
// appended and built again by the older CodeBurn; phase 3 is what the logs gain
// after the upgrade. Working folders sit outside the home folder so the stored
// lines do not depend on where the fixture was built.

type Entry = Record<string, unknown>

const app = '/work/app'
const other = '/work/other'

const said = (session: string, uuid: string, text: string, timestamp: string, cwd = app): Entry => ({
  type: 'user', sessionId: session, uuid, timestamp, cwd, message: { role: 'user', content: text },
})

const replied = (session: string, id: string, model: string, output: number, timestamp: string, content: unknown[] = [], cwd = app): Entry => ({
  type: 'assistant', sessionId: session, timestamp, cwd,
  message: {
    type: 'message', role: 'assistant', id, model, content,
    usage: { input_tokens: 1200, output_tokens: output, cache_read_input_tokens: 230, cache_creation_input_tokens: 300 },
  },
})

const edit = (id: string, path: string) => ({ type: 'tool_use', name: 'Edit', id, input: { file_path: `${app}/${path}`, old_string: 'a', new_string: 'b' } })
const bash = (id: string, command: string) => ({ type: 'tool_use', name: 'Bash', id, input: { command } })
const result = (session: string, uuid: string, tool: string, text: string, timestamp: string): Entry => ({
  type: 'user', sessionId: session, uuid, timestamp, cwd: app,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: text }] },
})

const sonnet = 'claude-sonnet-4-5'
const opus = 'claude-opus-4-1'

const phases: Record<string, Entry[]>[] = [
  {
    'app/one.jsonl': [
      said('one', 'a1', 'start the work', '2026-04-10T09:00:00Z'),
      replied('one', 'r1', sonnet, 80, '2026-04-10T09:01:00Z', [edit('t1', 'one.ts')]),
      said('one', 'a2', 'run the tests', '2026-04-10T09:10:00Z'),
      replied('one', 'r2', sonnet, 40, '2026-04-10T09:11:00Z', [bash('t2', 'npm test')]),
      result('one', 'a3', 't2', 'ok 12 passed', '2026-04-10T09:12:00Z'),
      replied('one', 'r3', opus, 120, '2026-04-10T09:13:00Z'),
    ],
    'other/two.jsonl': [
      said('two', 'b1', 'look over there', '2026-04-11T14:00:00Z', other),
      replied('two', 's1', opus, 60, '2026-04-11T14:01:00Z', [], other),
      said('two', 'b2', 'and fix it', '2026-04-11T23:58:00Z', other),
      replied('two', 's2', sonnet, 30, '2026-04-12T00:02:00Z', [], other),
    ],
  },
  {
    'app/one.jsonl': [
      said('one', 'a4', "that's the wrong file", '2026-04-12T10:00:00Z'),
      replied('one', 'r4', sonnet, 70, '2026-04-12T10:01:00Z', [edit('t3', 'two.ts')]),
    ],
    'app/three.jsonl': [
      said('three', 'c1', 'new session', '2026-04-13T08:00:00Z'),
      replied('three', 'u1', sonnet, 25, '2026-04-13T08:01:00Z'),
    ],
  },
  {
    'app/one.jsonl': [
      said('one', 'a5', 'one more', '2026-04-14T11:00:00Z'),
      replied('one', 'r5', opus, 55, '2026-04-14T11:01:00Z', [edit('t4', 'one.ts')]),
    ],
    'app/four.jsonl': [
      said('four', 'd1', 'after the upgrade', '2026-04-14T12:00:00Z'),
      replied('four', 'v1', sonnet, 15, '2026-04-14T12:01:00Z'),
    ],
  },
]

/// The lines each log gains in a phase (1 to 3), by path under the projects folder.
export function schemaLogs(phase: 1 | 2 | 3): Record<string, string> {
  return Object.fromEntries(Object.entries(phases[phase - 1]!).map(([path, entries]) =>
    [path, entries.map(entry => JSON.stringify(entry) + '\n').join('')]))
}

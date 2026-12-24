// What the commands of a session say about pull requests: pushes, commits, diffs, `gh pr` and the numbers they name. Only one command in
// fifteen says anything, and to find it all of them have to be read. So the words that count are kept in memory, by session, for as long
// as the stored session stays the same.
import { flatString } from '../../content-utils.js'
import { ghPrCommands, isCommit, prNumbersIn, pushes, readsCode } from '../../pr-signals.js'
import { each } from '../rows.js'
import { all, type Scope } from './models.js'

type Said = { step: number; position: number; text: string }
export type Command = Said & {
  session: number; ordinal: number; turnAt: number; call: number; at: number
  /** The command as the old way holds it, the same object wherever it is handed on. */
  item: { tool: string; command: string }
}
/** `is` names the stored session: its digest, and the first, the last and the number of its calls. `otherTimes`: some call has a time the
 * tool wrote in its own way. */
export type Kept = { session: number; is: string; calls: Map<number, Said[]>; otherTimes: boolean }

const kept = new Map<string, Map<number, Kept>>()

const AT = String.raw`(?:^|[\s;&|(\`])`
const GIT = String.raw`${AT}git(?:\s+-[Cc]\s+\S+)*\s+`
const WORDS = [String.raw`${GIT}push\b[^|;&\n]*`, String.raw`${GIT}(?:commit|diff)\b`, String.raw`${AT}gh\s+pr\s+[a-z-]+[^|;&\n]*`, String.raw`\/pulls?\/\d+\b`, String.raw`github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+`]
  .map(pattern => new RegExp(pattern, 'g'))

/** The places pr-signals.ts looks at, a line for each. It finds the same in them as in the whole command. */
export function wordsThatCount(command: string): string {
  const spans = WORDS.flatMap(word => [...command.matchAll(word)].map((found): [number, number] => [found.index, found.index + found[0].length])).sort((a, b) => a[0] - b[0])
  const lines: Array<[number, number]> = []
  for (const [from, to] of spans) {
    const line = lines.at(-1)
    if (line && from <= line[1]) line[1] = Math.max(line[1], to)
    else lines.push([from, to])
  }
  return flatString(lines.map(([from, to]) => command.slice(from, to)).join('\n'))
}

export const SAYS = `tc.kind = 'seq' AND tc.command IS NOT NULL AND ((instr(tc.command, 'git') AND (instr(tc.command, 'push') OR instr(tc.command, 'commit') OR instr(tc.command, 'diff')))
  OR instr(tc.command, 'gh pr') OR instr(tc.command, '/pull'))`

/** The commands of these sessions in the period that say something, in no order. */
export function readCommands(q: Scope, said: Kept[]): Command[] {
  const calls = new Map(said.flatMap(({ calls }) => [...calls]))
  const out: Command[] = []
  for (const row of all<Pick<Command, 'session' | 'ordinal' | 'turnAt' | 'call' | 'at'>>(q, `SELECT c.session_id session, t.ordinal, t.ts turnAt, c.id call, c.ts at
      FROM json_each($calls) x CROSS JOIN calls c ON c.id = x.value CROSS JOIN turns t ON t.id = c.turn_id WHERE c.counted = 1 AND ${q.within('c')}`, { $calls: JSON.stringify([...calls.keys()]) })) {
    for (const command of calls.get(row.call)!) out.push({ ...row, ...command, item: { tool: 'Bash', command: command.text } })
  }
  return out
}

export function keptCommands(q: Scope, sessions: Iterable<number>): Kept[] {
  const path = q.db.location() ?? ''
  const known = kept.get(path) ?? new Map<number, Kept>()
  if (path) kept.set(path, known)
  const rows = all<{ session: number; agent: number; digest: string | null; calls: string }>({ ...q, args: {} }, `SELECT s.id session, s.is_sidechain agent, k.value digest,
      (SELECT min(c.id) || ' ' || max(c.id) || ' ' || count(*) FROM calls c INDEXED BY calls_session WHERE c.session_id = s.id) calls
    FROM json_each($sessions) x CROSS JOIN sessions s ON s.id = x.value CROSS JOIN providers p ON p.id = s.provider_id LEFT JOIN state k ON k.key = 'session:' || p.name || char(0) || s.native_id`,
  { $sessions: JSON.stringify([...sessions]) })
  const out: Kept[] = []
  const missing = new Map<number, { agent: number; into: Kept }>()
  let calls = 0
  for (const row of rows) {
    const is = `${row.digest} ${row.calls}`
    const held = known.get(row.session)
    if (held?.is === is) { out.push(held); continue }
    const into: Kept = { session: row.session, is, calls: new Map(), otherTimes: false }
    out.push(into)
    missing.set(row.session, { agent: row.agent, into })
    calls += Number(row.calls.split(' ')[2])
  }
  if (!missing.size) return out

  const $sessions = JSON.stringify([...missing.keys()])
  for (const { session } of all<{ session: number }>({ ...q, args: {} }, `SELECT x.value session FROM json_each($sessions) x
      WHERE EXISTS (SELECT 1 FROM calls c INDEXED BY calls_session WHERE c.session_id = x.value AND c.ts_text IS NOT NULL)`, { $sessions })) missing.get(session)!.into.otherTimes = true
  const columns = 'c.session_id session, c.id call, tc.step, tc.position, tc.command text'
  // For most of the calls it is quicker to read the commands from end to end than call by call.
  const statement = q.db.prepare(calls > (q.db.prepare('SELECT max(id) n FROM calls').get()!.n as number) / 2
    ? `SELECT ${columns} FROM tool_calls tc CROSS JOIN calls c ON c.id = tc.call_id WHERE ${SAYS}`
    : `SELECT ${columns} FROM json_each($sessions) x CROSS JOIN calls c INDEXED BY calls_session ON c.session_id = x.value CROSS JOIN tool_calls tc ON tc.call_id = c.id WHERE ${SAYS}`)
  for (const row of each(statement, ...(statement.sourceSQL.includes('$sessions') ? [{ $sessions }] : []))) {
    const session = missing.get(row.session as number)
    if (!session) continue
    const command = row.text as string
    // Commits and diffs are asked of agents alone.
    if (!pushes(command).length && !ghPrCommands(command).length && !prNumbersIn(command).size && !(session.agent && (isCommit(command) || readsCode(command)))) continue
    const said = { step: row.step as number, position: row.position as number, text: wordsThatCount(command) }
    const there = session.into.calls.get(row.call as number)
    if (there) there.push(said)
    else session.into.calls.set(row.call as number, [said])
  }
  for (const [session, { into }] of missing) if (!into.is.startsWith('null ')) known.set(session, into)
  return out
}

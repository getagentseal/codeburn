/** What the last published update read: the stamp of every file it could have read, and what it took from the
 * folders it names. An update compares these first, so it opens only what changed. The stamps are taken before
 * the parse. A write that lands in between is read twice, never missed. */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { each } from './rows.js'
import { dailyCachePath, savedDaysFile } from '../daily-cache.js'
import { forgetGitOrigins, gitOriginKey } from '../git-origin.js'
import { folderLook, notedFolders, type Folders } from './folders.js'
import { inputStamp } from './input-check.js'
import { pathOrigins, reportPaths } from './origins.js'

/** One tool's files by path with their stamps, and what its discovery said about the rest (`about`). The stamp of a file
 * that is a source of its own ends with what discovery said of it. */
export type ToolInputs = { about: string; files: Map<string, string> }
export type Inputs = Map<string, ToolInputs>
export type ToolChange = { added: string[]; changed: string[]; gone: string[]; about: boolean }

const FILE = 'input:'
const TOOL = 'input-tool:'
const FACT = 'input-fact:'
/** Where it stands what the last update found of a tool, but for its single logs. */
export const toolKey = (tool: string): string => TOOL + tool

export const sha = (value: unknown) => createHash('sha1').update(JSON.stringify(value)).digest('hex')

export function inputsOf(tool: string, about: readonly string[], said: ReadonlyMap<string, string>, files: Iterable<[string, string]>): [string, ToolInputs] {
  const stamps = new Map<string, string>()
  // A missing file is one that is not there, whether its place was looked at or not.
  for (const [path, stamp] of files) if (stamp !== '-') stamps.set(path, said.has(path) ? `${stamp} ${sha(said.get(path)).slice(0, 12)}` : stamp)
  return [tool, { about: sha(about), files: stamps }]
}

export function storedInputs(db: DatabaseSync): Inputs {
  const tools: Inputs = new Map()
  for (const { key, value } of db.prepare("SELECT key, value FROM state WHERE key >= 'input-tool:' AND key < 'input-tool;'").all()) {
    tools.set(String(key).slice(TOOL.length), { about: String(value), files: new Map() })
  }
  // As bytes, because Node 22.15 ends a text at its first zero byte.
  for (const { key, value } of each(db.prepare("SELECT CAST(key AS BLOB) AS key, value FROM state WHERE key >= 'input:' AND key < 'input;'"))) {
    const text = Buffer.from(key as Uint8Array).toString()
    const cut = text.indexOf('\0')
    tools.get(text.slice(FILE.length, cut))?.files.set(text.slice(cut + 1), String(value))
  }
  return tools
}

export function saveInputs(db: DatabaseSync, now: Inputs): void {
  const before = storedInputs(db)
  const put = db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)')
  const drop = db.prepare('DELETE FROM state WHERE key = ?')
  for (const [tool, { about, files }] of now) {
    const old = before.get(tool)
    if (old?.about !== about) put.run(TOOL + tool, about)
    for (const [path, stamp] of files) if (old?.files.get(path) !== stamp) put.run(`${FILE}${tool}\0${path}`, stamp)
  }
  for (const [tool, { files }] of before) {
    const left = now.get(tool)
    if (!left) drop.run(TOOL + tool)
    for (const path of files.keys()) if (!left?.files.has(path)) drop.run(`${FILE}${tool}\0${path}`)
  }
}

/** The stamps of the files an update read, when the rest is as the last one left it. */
export function saveStamps(db: DatabaseSync, now: Inputs, tools: ReadonlyMap<string, ToolChange>): void {
  const put = db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)')
  for (const [tool, { added, changed }] of tools) for (const path of [...added, ...changed]) put.run(`${FILE}${tool}\0${path}`, now.get(tool)!.files.get(path)!)
}

/** Two stamps of a file, and what they tell of it. */
type Stamps = { was: string | undefined; is: string | undefined }
const stampsOf = (db: DatabaseSync, now: Inputs, tool: string, path: string): Stamps =>
  ({ was: db.prepare('SELECT value FROM state WHERE key = ?').get(`${FILE}${tool}\0${path}`)?.['value'] as string | undefined, is: now.get(tool)?.files.get(path) })
function parts({ was, is }: Stamps) {
  // As inputStamp writes them.
  const [a, b] = [was, is].map(stamp => (stamp ?? '').split(' ')[0]!.split(':')) as [string[], string[]]
  const same = (i: number) => a[i] !== undefined && a[i] === b[i]
  return { file: same(2) && same(3), time: same(0), touched: same(1), size: Number(b[4]) - Number(a[4]) }
}

/** Whether a file only got longer since the last update: the same file, and more in it. */
export function gotLonger(db: DatabaseSync, now: Inputs, tool: string, path: string): boolean {
  const { file, size } = parts(stampsOf(db, now, tool, path))
  return file && size > 0
}

/** Whether a file was changed since the last update and is not longer: written anew, perhaps with its time set back, or given
 * another time, other rights or marks. Nothing but what is in it tells which. A reader does not see it by itself when the
 * time is the one it had, and when its cache is older than the last update: to that one the log looks as if it had only grown. */
const isAnew = (stamps: Stamps): boolean => {
  if (stamps.was === undefined || stamps.was === stamps.is) return false
  const { file, time, touched, size } = parts(stamps)
  return file && size <= 0 && !(time && touched)
}
export const wasMadeAnew = (db: DatabaseSync, now: Inputs, tool: string, path: string): boolean => isAnew(stampsOf(db, now, tool, path))
export function allMadeAnew(before: Inputs, now: Inputs): Set<string> {
  return new Set([...now].flatMap(([tool, { files }]) => [...files].filter(([path, is]) => isAnew({ was: before.get(tool)?.files.get(path), is })).map(([path]) => path)))
}

/** Per tool, what is not as the last published update found it. */
export function changedInputs(before: Inputs, now: Inputs): Map<string, ToolChange> {
  const changes = new Map<string, ToolChange>()
  for (const tool of new Set([...before.keys(), ...now.keys()])) {
    const a = before.get(tool)
    const b = now.get(tool)
    const change: ToolChange = { added: [], changed: [], gone: [], about: a?.about !== b?.about }
    for (const [path, stamp] of b?.files ?? []) {
      const old = a?.files.get(path)
      if (old === undefined) change.added.push(path)
      else if (old !== stamp) change.changed.push(path)
    }
    for (const path of a?.files.keys() ?? []) if (!b?.files.has(path)) change.gone.push(path)
    if (change.about || change.added.length || change.changed.length || change.gone.length) changes.set(tool, change)
  }
  return changes
}

// ── What is not in a log ──────────────────────────────────────────────

/** The saved day history is a file other commands write too. */
export function historyFile(): string {
  const path = dailyCachePath()
  return inputStamp(statSync(path, { bigint: true, throwIfNoEntry: false }), path)
}

/** The stamp of that file for the days an update just took from it or wrote into it. None when another command wrote it
 * since, so that the next update looks again. `before`: its stamp when the update began. */
export function historyOf(before: string): string {
  const now = historyFile()
  const [mtime, , dev, ino, size] = now.split(':')
  const own = savedDaysFile
  return now === before || own && [own.mtimeNs, own.dev, own.ino, own.size].join() === [mtime, dev, ino, size].join() ? now : ''
}

/** Which project a call belongs to depends on the folder it ran in: whether the folder is still there, and the
 * first .git above it. A deleted worktree or a new checkout moves sessions although no log changed.
 * `known`: what is not looked at again. Nor is what the parser asked about, which is as the parser found it. */
export function foldersOf(db: DatabaseSync, known?: Folders): Folders {
  const look = folderLook()
  const seen = db.prepare(`SELECT cwd FROM cwd_folders UNION SELECT working_directory FROM sessions WHERE working_directory IS NOT NULL
    ORDER BY 1`).all().map(row => String(row['cwd']))
  return new Map(seen.map(cwd => [cwd, known?.get(cwd) ?? notedFolders()?.get(cwd) ?? look(cwd)]))
}
const factOf = (seen: Folders) => sha([...seen.values()])

/** The repository of every folder a report names. A process learns each once, so one that stays has to forget them first
 * (`forgetGitOrigins`). */
function repositories(db: DatabaseSync): string {
  const branches = db.prepare('SELECT project_key FROM report_branch_origins ORDER BY 1').all()
    .map(({ project_key: key }) => [key, gitOriginKey(String(key))])
  return sha([reportPaths(db).map(path => [path, ...pathOrigins(path)]), branches])
}

/** `config` is the text the settings were read as. The settings file is not among the inputs, so that a change after
 * they were read is still a change next time. The price list counts through snapshotKey. */
function facts(config: string | undefined, history: string): Record<string, string> {
  return { config: sha(config ?? null), history }
}
const places = (db: DatabaseSync, seen: Folders): Record<string, string> => ({ folders: factOf(seen), repositories: repositories(db) })

function save(db: DatabaseSync, found: Record<string, string>): void {
  const put = db.prepare('INSERT INTO state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value')
  for (const [name, value] of Object.entries(found)) put.run(FACT + name, value)
}

/** For a pass over every log. `known`: the folders as they were before the first log was read. `history`: see `historyOf`. */
export const saveFacts = (db: DatabaseSync, config: string | undefined, known: Folders | undefined, history: string): void =>
  save(db, { ...facts(config, history), ...places(db, foldersOf(db, known)) })

/** For a pass that found the facts as they were stored, and brought no project: only its sessions can name another folder.
 * A folder it did not look at is stored as it was seen last, so that a change since is still a change. */
export function saveFolders(db: DatabaseSync, known: Folders): Folders {
  const seen = foldersOf(db, known)
  save(db, { folders: factOf(seen) })
  return seen
}

/** For a pass that changed the saved days alone. A saved day can name a folder no report named before. */
export const saveHistory = (db: DatabaseSync, history: string): void => save(db, { history, repositories: repositories(db) })

function differing(db: DatabaseSync, found: Record<string, string>): string[] {
  const stored = db.prepare('SELECT value FROM state WHERE key = ?')
  return Object.entries(found).filter(([name, value]) => stored.get(FACT + name)?.value !== value).map(([name]) => name)
}

/** `known`: the folders were looked at a moment ago and are not asked about again, nor is which repository they are in. */
export function changedFacts(db: DatabaseSync, config: string | undefined, known?: Folders): { why: string[]; folders: Folders } {
  const seen = known ?? foldersOf(db)
  return { why: differing(db, { ...facts(config, historyFile()), ...(known ? {} : places(db, seen)) }), folders: seen }
}

/** The folders as they are now, or undefined when one or its remote changed although no log did. Also when another command wrote the
 * saved days: until they are taken in, Plans reads the logs. */
export function lookAtPlaces(db: DatabaseSync): Folders | undefined {
  forgetGitOrigins()
  const seen = foldersOf(db)
  return differing(db, { history: historyFile(), ...places(db, seen) }).length ? undefined : seen
}

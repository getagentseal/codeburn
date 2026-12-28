import { overlay, quickOnly } from './quick.js'
import { acquireCacheRefreshLock } from '../cache-refresh-lock.js'
import { hasStories } from './sync-types.js'
import { sanitizeAnalysis } from './analysis.js'
import { hasObservations } from './sync-types.js'
import { gzipSync, gunzipSync } from 'node:zlib'
import { type Cursor, type Block, blockFor, readBlocks, syncBlocks } from './sync-blocks.js'
import { mayRead } from './sync-text.js'
import { advanced, presets, type Conversation } from './sync-types.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getSharingDir, loadPeers, loadRemotes, type RemoteDevice } from './store.js'
import { loadOrCreateIdentity } from './identity.js'
import { fetchSync } from './client.js'
import {
  categories,
  quality,
  select,
  numbers,
  type Day,
  type Policy,
  type Connection,
  type Snapshot,
  type Category,
  type RecordRow,
  type Report,
} from './sync-types.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const disabled: Policy = { enabled: false, categories: [] }
const hex = /^[a-f0-9]{64}$/
const file = (dir: string, id: string, kind: string) => {
  if (!hex.test(id)) throw new Error('Invalid peer ID')
  return join(dir, 'sync-v1', id + '-' + kind + '.json')
}
async function read<T>(path: string): Promise<T | undefined> {
  try {
    const raw = await readFile(path)
    return JSON.parse((path.endsWith('.gz') ? gunzipSync(raw) : raw).toString())
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
async function save(dir: string, path: string, value: unknown) {
  await mkdir(join(dir, 'sync-v1'), { recursive: true, mode: 0o700 })
  const temp = path + '.' + randomUUID()
  try {
    const json = JSON.stringify(value)
    await writeFile(temp, path.endsWith('.gz') ? gzipSync(json, { level: 3 }) : json, { mode: 0o600, flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}
type Direction = Connection['direction']
type Config = Policy & { pair: string; revision: string }
async function policy(dir: string, id: string, dirn: Direction, token: string) {
  const p = await read<Config>(file(dir, id, dirn))
  return p?.pair === hash(token) ? p : { ...disabled, revision: '', pair: '' }
}
export async function configure(dir: string, id: string, dirn: Direction, enabled: boolean, keys: Category[]) {
  const list = dirn === 'send' ? await loadPeers(dir) : await loadRemotes(dir)
  const peer = list.find((p) => p.fingerprint === id)
  if (!peer) throw new Error('Computer no longer paired')
  await save(dir, file(dir, id, dirn), { enabled, categories: select(keys), pair: hash(peer.token), revision: randomUUID() })
  if (dirn === 'receive') await forget(dir, id)
}
export async function forget(dir: string, id: string) {
  await save(dir, file(dir, id, 'epoch'), randomUUID())
  await rm(file(dir, id, 'quick') + '.gz', { force: true })
  await rm(file(dir, id, 'snapshot') + '.gz', { force: true })
  await rm(file(dir, id, 'snapshot'), { force: true })
  await rm(file(dir, id, 'texts'), { recursive: true, force: true })
}
export async function unpairSync(dir: string, id: string) {
  if (!hex.test(id)) return
  await forget(dir, id)
  await rm(file(dir, id, 'receive'), { force: true })
  await rm(file(dir, id, 'epoch'), { force: true })
}

export async function cached(dir: string, r: RemoteDevice): Promise<Snapshot | undefined> {
  if (!hex.test(r.fingerprint)) return
  const p = await policy(dir, r.fingerprint, 'receive', r.token)
  if (!p.enabled) return
  return overlay(await snapshotOf(dir, r.fingerprint, p.revision, false), await snapshotOf(dir, r.fingerprint, p.revision, true))
}
async function snapshotOf(dir: string, id: string, revision: string, quick: boolean) {
  const saved = quick
    ? await read<Snapshot & { revision: string }>(file(dir, id, 'quick') + '.gz')
    : ((await read<Snapshot & { revision: string }>(file(dir, id, 'snapshot') + '.gz')) ??
      (await read<Snapshot & { revision: string }>(file(dir, id, 'snapshot'))))
  if (saved?.revision !== revision) return
  return { started: saved.started, saved: saved.saved, categories: saved.categories, days: saved.days }
}

type Offset = { date: string; digest: string; offset: number }
type Request = {
  quick?: boolean
  fragments?: true
  resume?: Offset
  cursors?: Cursor[]
  ids?: string[]
  categories: Category[]
  known: Record<string, string>
}
type Reply = {
  grants?: Category[]
  fragment?: Offset & { bytes: string; final: boolean }
  blocks?: Block[]
  version: 1
  categories: Category[]
  dates: string[]
  changed: Day[]
  more: boolean
}
export async function serveSync(
  dir: string,
  id: string,
  token: string,
  body: unknown,
  source: (keys: Category[], quick?: boolean) => Promise<Day[]>,
): Promise<Reply> {
  const request = body as Request
  const wanted = select(request.categories)
  const p = await policy(dir, id, 'send', token)
  const grants = p.enabled ? wanted.filter((k) => p.categories.includes(k)) : []
  const allowed = request.quick ? quickOnly(grants) : grants
  if (request.ids !== undefined) throw Error('Update the receiving device')
  if (request.cursors !== undefined) {
    if (!Array.isArray(request.cursors) || !request.cursors.length || request.cursors.length > 8) throw Error('Invalid batch')
    const blocks: Block[] = []
    if (mayRead(allowed)) for (const cursor of request.cursors) blocks.push(await blockFor(cursor, allowed))
    if ((await policy(dir, id, 'send', token)).revision !== p.revision) throw Error('Permission changed')
    return { version: 1, categories: allowed, dates: [], changed: [], more: false, blocks }
  }
  const days = allowed.length
    ? (await source(allowed, request.quick === true)).map((d) => ({ date: d.date, rows: d.rows.map((r) => clean(r, allowed)) }))
    : []
  const now = await policy(dir, id, 'send', token)
  if (now.revision !== p.revision) throw new Error('Permission changed')
  const changed: Day[] = []
  let size = 0,
    more = false
  for (const d of days) {
    if (request.known?.[d.date] === hash(d)) continue
    size += Buffer.byteLength(JSON.stringify(d))
    if (size > 12_000_000) {
      if (!changed.length) {
        if (!request.fragments) throw Error('Update the receiving device to transfer large days')
        const digest = hash(d)
        const offset = request.resume?.date === d.date && request.resume.digest === digest ? request.resume.offset : 0
        const data = Buffer.from(JSON.stringify(d))
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= data.length) throw Error('Invalid sync offset')
        const chunk = data.subarray(offset, offset + 8_000_000)
        return {
          version: 1,
          grants: request.quick ? grants : undefined,
          categories: allowed,
          dates: days.map((d) => d.date),
          changed,
          more: true,
          fragment: { date: d.date, digest, offset, bytes: chunk.toString('base64'), final: offset + chunk.length === data.length },
        }
      }
      more = true
      break
    }
    changed.push(d)
  }
  return { version: 1, grants: request.quick ? grants : undefined, categories: allowed, dates: days.map((d) => d.date), changed, more }
}

const validDay = (s: string) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && new Date(s).toISOString().slice(0, 10) === s
function label(value: string) {
  if (typeof value !== 'string' || value.length > 160 || /[\x00-\x1f]/.test(value)) throw new Error('Invalid sync label')
  return value
}
function clean(row: RecordRow, allowed: Category[]): RecordRow {
  if (!allowed.includes(row.kind)) throw new Error('Unexpected category')
  const out: RecordRow = { kind: row.kind, name: label(row.name), ...numbers(row) }
  if (row.kind === 'usage' && row.carried === true) out.carried = true
  if (row.kind === 'models' && allowed.includes('tools') && row.tool) out.tool = label(row.tool)
  if (row.kind === 'hours') {
    if (!/^(?:[0-9]|1[0-9]|2[0-3])$/.test(row.name)) throw Error('Invalid hour')
    out.estimated = numbers({ cost: row.estimated }).cost
  }
  if (row.kind === 'quality') {
    if (!allowed.includes('models')) out.name = 'total'
    out.quality = quality(row.quality)
    if (allowed.includes('tasks') && row.tasks)
      out.tasks = Object.fromEntries(Object.entries(row.tasks).map(([k, v]) => [label(k), quality(v)]))
  }
  if (
    row.kind === 'pulls' &&
    row.delivery &&
    allowed.includes('delivery') &&
    allowed.includes('results') &&
    allowed.includes('hours')
  ) {
    const d = row.delivery
    out.delivery = {
      openedAt: d.openedAt ? new Date(d.openedAt).toISOString() : undefined,
      mergedAt: d.mergedAt ? new Date(d.mergedAt).toISOString() : undefined,
      followUpRounds: d.followUpRounds != null ? numbers({ calls: d.followUpRounds }).calls : undefined,
      followUpPushes: numbers({ calls: d.followUpPushes }).calls,
      reviewCostUSD: numbers({ cost: d.reviewCostUSD }).cost,
      oneShot: typeof d.oneShot === 'boolean' ? d.oneShot : undefined,
    }
  }
  if (row.kind === 'git' || row.kind === 'archive') {
    if (!row.analysis || !row.checked || !/^[a-z0-9_-]+$/i.test(row.name)) throw Error('Invalid monthly report')
    out.analysis = sanitizeAnalysis(row.analysis, row.kind)
    if (row.kind === 'git' && row.commitKeys !== undefined) {
      if (
        !Array.isArray(row.commitKeys) ||
        row.commitKeys.length !== out.analysis.commits ||
        row.commitKeys.some((k) => typeof k !== 'string' || !hex.test(k))
      )
        throw Error('Invalid Git fingerprints')
      out.commitKeys = row.commitKeys
    }
    out.checked = new Date(row.checked).toISOString()
  }
  if (row.kind === 'sessions') {
    if (hasStories(allowed) && row.story) {
      const stamp = (n: number) => {
        if (!Number.isSafeInteger(n) || !Number.isFinite(new Date(n).getTime())) throw Error('Invalid timestamp')
        return n
      }
      out.story = {
        steps: row.story.steps.map(([at, model, helper]) => {
          if (helper === undefined) return [stamp(at), label(model)]
          if (typeof helper !== 'string' || !hex.test(helper)) throw Error('Invalid helper reference')
          return [stamp(at), label(model), helper]
        }),
        prompts: row.story.prompts.map(([at, one, repeat]) => [stamp(at), one === true, repeat === true]),
      }
    }
    if (allowed.includes('accounts') && typeof row.account === 'string' && /^[a-f0-9]{16}$/.test(row.account))
      out.account = row.account
    if (allowed.includes('projects') && typeof row.projectKey === 'string' && /^[a-f0-9]{16}$/.test(row.projectKey))
      out.projectKey = row.projectKey
    if (allowed.includes('hours') && allowed.includes('actions') && row.helpers)
      out.helpers = row.helpers.map(([id, at]) => {
        if (typeof id !== 'string' || !hex.test(id) || !Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime()))
          throw Error('Invalid helper')
        return [id, at]
      })
    if (!hex.test(row.name)) throw new Error('Invalid session')
    if (Number.isSafeInteger(row.turns) && row.turns! >= 0) out.turns = row.turns
    if (hasObservations(allowed)) {
      const positive = (cost: number) => numbers({ cost }).cost
      if (row.promptsMeasured)
        out.promptsMeasured = row.promptsMeasured.map(([m, t, c, e]) => [
          label(m),
          label(t),
          c === null ? null : positive(c),
          positive(e),
        ])
      if (row.editsMeasured)
        out.editsMeasured = row.editsMeasured.map(([m, t, c, k, r, i, o, a, b]) => [
          label(m),
          label(t),
          positive(c),
          k === true,
          positive(r),
          positive(i),
          positive(o),
          positive(a),
          positive(b),
        ])
    }
    if (row.facts)
      out.facts = row.facts.map((f) => {
        const item: import('./sync-types.js').Fact = numbers(f)
        if (allowed.includes('quality') && f.quality) item.quality = quality(f.quality)
        if (allowed.includes('models') && f.model) item.model = label(f.model)
        if (allowed.includes('tasks') && f.task) item.task = label(f.task)
        if (allowed.includes('hours') && Number.isInteger(f.hour) && f.hour! >= 0 && f.hour! < 24) item.hour = f.hour
        return item
      })
    if (allowed.includes('actions') && row.actions)
      out.actions = row.actions.map((a) => {
        if (!['command', 'server', 'helper', 'skill'].includes(a.group) || !Number.isSafeInteger(a.count) || a.count < 0)
          throw Error('Invalid action')
        return { group: a.group, name: label(a.name), count: a.count, cost: numbers({ cost: a.cost }).cost }
      })
    if (row.segments)
      out.segments = row.segments.map((part) => {
        const item: import('./sync-types.js').Slice = numbers(part)
        if (allowed.includes('models') && part.models)
          item.models = Object.fromEntries(Object.entries(part.models).map(([m, c]) => [label(m), numbers({ cost: c }).cost]))
        if (allowed.includes('branches') && part.branch) item.branch = label(part.branch)
        if (allowed.includes('tasks') && part.category) item.category = label(part.category)
        if (allowed.includes('pulls') && part.prs) item.prs = part.prs.map(label).filter((v) => /^[\w.-]+\/[\w.-]+#\d+$/.test(v))
        return item
      })
    out.start = new Date(row.start!).toISOString()
    out.end = new Date(row.end!).toISOString()
    if (allowed.includes('models') && row.models) out.models = row.models.map(label)
    if (allowed.includes('projects') && row.project) out.project = label(row.project)
    if (allowed.includes('tools') && row.tool) out.tool = label(row.tool)
  }
  return out
}

function textPath(dir: string, id: string, key: string) {
  if (!hex.test(key)) throw new Error('Invalid session')
  return join(file(dir, id, 'texts'), key + '.json')
}
function validateText(raw: Conversation, keys: Category[]): Conversation {
  if (!Array.isArray(raw.messages)) throw new Error('Invalid transcript')
  return {
    truncated: raw.truncated === true,
    messages: raw.messages.map((m) => {
      if (
        typeof m.text !== 'string' ||
        !((m.role === 'user' && keys.includes('prompts')) || (m.role === 'assistant' && keys.includes('replies')))
      )
        throw new Error('Unauthorized message')
      return { role: m.role, at: new Date(m.at).toISOString(), text: m.text }
    }),
  }
}
export async function readText(dir: string, id: string, key: string, page?: number): Promise<Conversation> {
  const remote = (await loadRemotes(dir)).find((r) => r.fingerprint === id)
  if (!remote) throw new Error('Unknown computer')
  const snapshot = await cached(dir, remote)
  if (
    !snapshot ||
    !mayRead(snapshot.categories) ||
    !snapshot.days.some((day) => day.rows.some((r) => r.kind === 'sessions' && r.name === key))
  )
    return { messages: [] }
  const current = await policy(dir, id, 'receive', remote.token)
  const blocks = await readBlocks(file(dir, id, 'texts'), key, current.revision, snapshot.categories, page)
  if (blocks) return blocks
  const stored = await read<{ revision: string; data: Conversation }>(textPath(dir, id, key))
  const p = await policy(dir, id, 'receive', remote.token)
  if (!stored || stored.revision !== p.revision) return { messages: [] }
  return validateText(stored.data, snapshot.categories)
}
export async function pullSync(dir: string, r: RemoteDevice, automatic = false, quick = false) {
  if (!hex.test(r.fingerprint)) throw Error('Invalid peer ID')
  const started = Date.now()
  const lock = await acquireCacheRefreshLock({
    cacheDir: join(dir, 'sync-v1'),
    lockFile: (quick ? 'quick-' : 'pull-') + r.fingerprint + '.lock',
    waitMs: 210000,
  })
  if (lock.outcome === 'completed-by-other') {
    const recent = await cached(dir, r)
    if (((quick ? recent?.saved : recent?.fullSaved) ?? 0) >= started) return
    throw Error('Concurrent sync did not finish')
  }
  if (lock.outcome !== 'acquired') throw Error('Sync unavailable: ' + lock.outcome)
  try {
    await pullLocked(dir, r, started, automatic, quick, lock.handle.verifyStillOwner)
  } finally {
    await lock.handle.release()
  }
}
async function pullLocked(
  dir: string,
  r: RemoteDevice,
  started: number,
  automatic: boolean,
  quick: boolean,
  owns: () => Promise<boolean>,
) {
  const id = r.fingerprint,
    p = await policy(dir, id, 'receive', r.token)
  if (!p.enabled || p.paused) return
  const identity = await loadOrCreateIdentity(dir)
  if (identity.fingerprint === id) throw new Error('Cannot sync with this computer')
  let epoch = await read<string>(file(dir, id, 'epoch'))
  const old = await snapshotOf(dir, id, p.revision, quick)
  const other = await snapshotOf(dir, id, p.revision, !quick)
  const last = quick ? Math.max(old?.saved ?? 0, other?.saved ?? 0) : (old?.saved ?? 0)
  if (last > started || (automatic && last && Date.now() - last < (quick ? 240000 : 840000))) return
  let cleared = false
  const verify = async () => {
    if (!(await owns()) || (await read<string>(file(dir, id, 'epoch'))) !== epoch)
      throw Error('Sync interrupted by a permission change')
  }
  const days = new Map(old?.days.map((d) => [d.date, d]))
  let resume: Offset | undefined
  let parts: Buffer[] = []
  for (let page = 0; page < 256; page++) {
    const known = Object.fromEntries([...days].map(([key, d]) => [key, hash(d)]))
    const res = await fetchSync({ identity, host: r.host, port: r.port, expectedFingerprint: id }, r.token, {
      categories: p.categories,
      quick,
      known,
      fragments: true,
      resume,
    })
    if ([401, 403, 404].includes(res.status)) await forget(dir, id)
    if (res.status !== 200) throw new Error(res.status === 404 ? 'Update CodeBurn on the sharing computer' : 'Sync HTTP ' + res.status)
    const reply = res.json as Reply
    if (reply.version !== 1 || !reply.dates.every(validDay)) throw new Error('Invalid sync response')
    const allowed = select(reply.categories)
    if (allowed.some((k) => !p.categories.includes(k))) throw new Error('Unexpected permissions')
    if (quick && !reply.grants) throw Error('Quick sync requires an updated source')
    const granted = quick ? select(reply.grants) : allowed
    if (quick && (granted.some((k) => !p.categories.includes(k)) || quickOnly(granted).join() !== allowed.join()))
      throw Error('Invalid quick reply')
    await verify()
    if (!cleared && [old, other].some((snapshot) => snapshot?.categories.some((k) => !granted.includes(k)))) {
      await forget(dir, id)
      epoch = await read<string>(file(dir, id, 'epoch'))
      cleared = true
    }
    const keep = new Set(reply.dates)
    for (const key of days.keys()) if (!keep.has(key)) days.delete(key)
    if (reply.fragment) {
      const f = reply.fragment
      if (!reply.more || reply.changed.length || !keep.has(f.date) || !hex.test(f.digest)) throw Error('Invalid sync fragment')
      if (f.offset === 0) parts = []
      else if (!resume || resume.digest !== f.digest || resume.date !== f.date || resume.offset !== f.offset)
        throw Error('Discontinuous sync fragment')
      const chunk = Buffer.from(f.bytes, 'base64')
      if (!chunk.length || chunk.length > 8_000_000 || f.offset + chunk.length > 256_000_000) throw Error('Invalid sync size')
      parts.push(chunk)
      resume = { date: f.date, digest: f.digest, offset: f.offset + chunk.length }
      if (!f.final) continue
      const d = JSON.parse(Buffer.concat(parts).toString()) as Day
      if (d.date !== f.date || hash(d) !== f.digest) throw Error('Inconsistent sync day')
      reply.changed.push(d)
    }
    parts = []
    resume = undefined
    for (const d of reply.changed) {
      if (!keep.has(d.date)) throw new Error('Invalid sync date')
      days.set(d.date, { date: d.date, rows: d.rows.map((row) => clean(row, allowed)) })
    }
    if (reply.more) continue
    if (days.size !== keep.size) throw new Error('Incomplete sync response')
    const current = await policy(dir, id, 'receive', r.token)
    if (current.paused || current.revision !== p.revision) throw new Error('Sync settings changed')
    for (const day of days.values()) day.rows = day.rows.map((row) => clean(row, allowed))
    const snapshot = {
      revision: p.revision,
      started,
      saved: Date.now(),
      categories: allowed,
      days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    }
    const guard = async () => {
      await verify()
      const check = await policy(dir, id, 'receive', r.token)
      if (check.paused || check.revision !== p.revision) throw Error('Sync settings changed')
    }
    if (quick) {
      await guard()
      await save(dir, file(dir, id, 'quick') + '.gz', snapshot)
      return
    }
    if (!mayRead(allowed)) await rm(file(dir, id, 'texts'), { recursive: true, force: true })
    if (mayRead(allowed)) {
      const ids = new Set<string>()
      for (const day of snapshot.days) for (const row of day.rows) if (row.kind === 'sessions') ids.add(row.name)
      await syncBlocks(
        file(dir, id, 'texts'),
        allowed,
        p.revision,
        ids,
        async (cursors) => {
          const response = await fetchSync({ identity, host: r.host, port: r.port, expectedFingerprint: id }, r.token, {
            categories: allowed,
            cursors,
          })
          if ([401, 403].includes(response.status)) await forget(dir, id)
          if (response.status !== 200) throw Error('Conversation sync interrupted. Retry to resume.')
          const batch = response.json as Reply
          if (select(batch.categories).join() !== allowed.join()) {
            await forget(dir, id)
            throw Error('Conversation permission changed')
          }
          if (!batch.blocks) throw Error('Update CodeBurn on the sharing computer')
          return { blocks: batch.blocks, bytes: response.bytes ?? 0 }
        },
        guard,
      )
    }
    await guard()
    await save(dir, file(dir, id, 'snapshot') + '.gz', snapshot)
    await rm(file(dir, id, 'snapshot'), { force: true })
    return
  }
  throw new Error('Sync exceeded page limit')
}

export async function settings(dir: string, refresh?: string, automatic = false, quick = false): Promise<Connection[]> {
  const result: Connection[] = []
  for (const direction of ['send', 'receive'] as const) {
    for (const peer of direction === 'send' ? await loadPeers(dir) : await loadRemotes(dir)) {
      const id = peer.fingerprint
      const { enabled, categories, paused } = await policy(dir, id, direction, peer.token)
      const row: Connection = { id, name: peer.name, direction, enabled, categories, paused }
      if (direction === 'receive' && enabled) {
        const remote = peer as RemoteDevice
        if (refresh === 'all' || refresh === id) {
          try {
            await pullSync(dir, remote, automatic, quick)
          } catch (e) {
            row.error = (e as Error).message
          }
        }
        const history = await cached(dir, remote)
        if (history) {
          row.fullSaved = history.fullSaved
          row.saved = history.saved
          row.available = history.categories
        }
      }
      result.push(row)
    }
  }
  return result
}
export async function syncCommand(
  action: string,
  id: string,
  choice: string,
  dir = getSharingDir(),
): Promise<Connection[] | Report[]> {
  if (action === 'send' || action === 'receive') {
    const keys =
      choice === 'all'
        ? [...advanced]
        : choice === 'off'
          ? []
          : Object.hasOwn(presets, choice)
            ? [...presets[choice as keyof typeof presets]]
            : select(choice.split(','))
    await configure(dir, id, action, keys.length > 0, keys)
  } else if (action === 'pause' || action === 'resume') {
    const peer = (await loadRemotes(dir)).find((r) => r.fingerprint === id)
    if (!peer) throw new Error('Computer no longer paired')
    const p = await policy(dir, id, 'receive', peer.token)
    if (!p.enabled) throw new Error('Sync disabled')
    await save(dir, file(dir, id, 'receive'), { ...p, paused: action === 'pause' })
  } else if (action === 'clear') await configure(dir, id, 'receive', false, [])
  else if (action === 'report') {
    const reports: Report[] = []
    for (const r of await loadRemotes(dir)) {
      const snapshot = await cached(dir, r)
      if (snapshot) reports.push({ ...snapshot, id: r.fingerprint, name: r.name, local: false })
    }
    if (reports.length) {
      const { loadPricing } = await import('../models.js')
      await loadPricing()
      const { collect } = await import('./sync-source.js')
      const keys = categories.filter((k) => reports.some((r) => r.categories.includes(k)))
      reports.unshift({
        id: 'local',
        name: 'local',
        local: true,
        categories: keys,
        saved: Date.now(),
        days: await collect(keys, true),
      })
    }
    return reports
  } else if (action !== 'status' && action !== 'pull' && action !== 'refresh' && action !== 'quick')
    throw new Error('Unknown device-sync action')
  return settings(
    dir,
    ['pull', 'refresh', 'quick'].includes(action) ? id : undefined,
    action === 'refresh',
    action === 'refresh' || action === 'quick',
  )
}

// A snapshot can fill an unavailable device. Never add it on top of a live response.
export async function offlineUsage(dir: string, r: RemoteDevice, query: import('./share-server.js').UsageQuery) {
  const snapshot = await cached(dir, r)
  if (!snapshot?.categories.includes('usage')) return
  const { periodInfoFromQuery } = await import('../cli-date.js')
  const { toDateString } = await import('../daily-cache.js')
  const { range } = periodInfoFromQuery(query, 'month')
  const from = toDateString(range.start),
    to = toDateString(range.end)
  const total = numbers({}),
    sessions = new Set<string>()
  const daily = []
  for (const d of snapshot.days) {
    const row = d.rows.find((r) => r.kind === 'usage')
    if (!row) continue
    const topModels = d.rows.filter((r) => r.kind === 'models').map((r) => ({ name: r.name, ...numbers(r) }))
    daily.push({ date: d.date, ...numbers(row), topModels })
    if (d.date < from || d.date > to) continue
    for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += row[k]
    for (const r of d.rows) if (r.kind === 'sessions') sessions.add(r.name)
  }
  return { cachedAt: snapshot.saved, payload: { current: { ...total, sessions: sessions.size }, history: { daily } } }
}

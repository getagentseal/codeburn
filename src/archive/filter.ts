import { hash } from 'node:crypto'
import { bashCommandsOfEntry, compactEntry, parseJsonlLine } from '../parser.js'
import type { AssistantMessageContent, JournalEntry } from '../types.js'
import { redact, redactEmails } from './secrets.js'
import { image, stubBinaryRuns } from './images.js'
import type { FilteredLine, RuleDelta } from './schema.js'

export const FILTER_VERSION = 12
export const FILTER_RULES = [
  'drop-request-dumps', 'stub-images', 'drop-signatures', 'share-boilerplate',
  'stub-file-reads', 'trim-long-output', 'redact-secrets', 'redact-emails',
] as const
export type FilterRule = typeof FILTER_RULES[number]
type Fields = Record<string, unknown>

const discarded = new Set(['api-request', 'api-request-blob', 'api-request-shape', 'file-history-snapshot'])
export const readTools = new Set(['Read', 'FileReadTool', 'read', 'file_read', 'read_file'])
const outputs = new Set(['content', 'stdout', 'stderr', 'output', 'text', 'result'])
const sha256 = (data: string | Buffer) => hash('sha256', data)
const object = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value)
const dataUrl = /data:([\w.+-]+\/[\w.+-]+)(?:;[\w.-]+=[^;,\s]+)*;base64,([\w+/-]+(?:\r?\n[\w+/-]+)*={0,2})/gi
const wholeDataUrl = new RegExp('^' + dataUrl.source + '$', 'i')
const base64Field = /^(?:(?:image|file|data|binary)_?base64|base64(?:_?(?:image|file|data|binary))?)$/i

function payloadType(value: Fields, inherited?: string) {
  const media = value.media_type ?? value.mediaType ?? value.mimeType ?? value.mime_type ?? value.type
  if (typeof media === 'string' && media.includes('/') && /^[\w.+-]+\/[\w.+-]+$/.test(media)) return media
  return inherited ?? (value.type === 'image' ? 'image/unknown' : undefined)
}

function isPayload(value: Fields, key: string, field: string, data: string, media?: string) {
  if (field === 'source' && media?.startsWith('image/')) return wholeDataUrl.test(data) || /^[\w+/\r\n-]+={0,2}$/.test(data)
  if (field !== 'data') return field.includes('64') && base64Field.test(field)
  if (value.type === 'base64' || value.encoding === 'base64' || base64Field.test(key) || media?.startsWith('image/')) return true
  if (!media && key !== 'source' && key !== 'file') return false
  // Short metadata words can also be syntactically valid base64.
  if ((!media || media.startsWith('text/')) && data.length < 32 && !data.endsWith('=')) return false
  return /^[\w+/\r\n-]+={0,2}$/.test(data)
}

function filePath(value: Fields) {
  const path = value.filePath ?? value.file_path ?? value.path
  if (typeof path === 'string') return path
}

function countLines(text: string) {
  if (!text) return 0
  let lines = text.endsWith('\n') ? 0 : 1
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++
  return lines
}

const endBytes = 8192
const trimLimit = endBytes * 2

function boundary(data: Buffer, at: number, step: number) {
  at = Math.min(data.length, Math.max(0, at))
  while (at > 0 && at < data.length && (data[at] & 0xc0) === 0x80) at += step
  return at
}

function trim(texts: string[], original: string): (string | undefined)[] {
  const data = texts.map(text => Buffer.from(text))
  const total = data.reduce((sum, item) => sum + item.length, 0)
  const marker = `\n[trimmed bytes=${Buffer.byteLength(original)} sha256=${sha256(original)}]\n`
  let end = 0
  let marked = false
  return data.map((item, i) => {
    const start = end
    end += item.length
    const head = boundary(item, endBytes - start, -1)
    const tail = boundary(item, total - endBytes - start, 1)
    const mark = !marked && end >= endBytes
    if (mark) marked = true
    else if (head === item.length || tail === 0) return texts[i]
    else if (!head && tail === item.length) return undefined
    return item.toString('utf8', 0, head) + (mark ? marker : '') + item.toString('utf8', tail)
  })
}

const estimatedChars = (entry: unknown) =>
  entry ? (compactEntry(entry as JournalEntry).message as AssistantMessageContent | undefined)?.estimatedOutputChars : undefined

const blockText = (item: unknown) => typeof item === 'string' ? item : object(item) && typeof item.text === 'string' ? item.text : undefined

export function droppedKind(raw: Buffer): { kind: string; rule: string } | undefined {
  // A nested message can carry the first type. Only trust an initial root field.
  const first = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/.exec(raw.toString('utf8', 0, 80))?.[1]
  return first && discarded.has(first) ? { kind: first, rule: 'drop-request-dumps' } : undefined
}

// The parsed record is never modified: changed parts are copied, so an
// unchanged line comes back flagged with its input text as `serialized`.
export function filterLine(raw: Buffer, readPaths: ReadonlyMap<string, string>): FilteredLine & { unchanged?: true } {
  const line: FilteredLine & { unchanged?: true } = { kind: 'invalid', ruleDeltas: {}, redactions: {}, blobs: [], reads: [] }
  function count(rule: FilterRule, before: number, after: number) {
    const delta = line.ruleDeltas[rule] ??= { lines: 1, bytesIn: 0, bytesKept: 0, bytesDropped: 0 }
    delta.bytesIn += before
    delta.bytesKept += after
    delta.bytesDropped = Math.max(0, delta.bytesIn - delta.bytesKept)
  }

  const first = droppedKind(raw)?.kind
  let root: unknown
  let source = ''
  if (first) {
    line.kind = first
  } else {
    try {
      source = raw.toString('utf8')
      root = JSON.parse(source)
    } catch {
      return { ...line, invalid: true }
    }
    line.kind = object(root) && typeof root.type === 'string' ? root.type : 'unknown'
  }
  if (discarded.has(line.kind)) {
    count('drop-request-dumps', raw.length + 1, 0)
    return line
  }

  const record = object(root) ? root : {}
  const mirror = object(record.toolUseResult) ? record.toolUseResult : undefined
  const file = mirror && object(mirror.file) ? mirror.file : undefined
  const content = object(record.message) ? record.message.content : undefined
  const single = Array.isArray(content) && content.length === 1 ? content[0] : undefined
  const readPath = single?.type === 'tool_result' && !single.is_error ? readPaths.get(single.tool_use_id) : undefined
  const mirrorPath = mirror?.type === 'text' ? filePath(file ?? mirror) ?? readPath : readPath

  function replace(rule: FilterRule, before: unknown, after: unknown) {
    count(rule, Buffer.byteLength(JSON.stringify(before)), Buffer.byteLength(JSON.stringify(after)))
    return after
  }

  function clean(value: string, key: string) {
    const result = redact(value, key, line.redactions)
    if (result !== value) replace('redact-secrets', value, result)
    const masked = redactEmails(result, line.redactions)
    if (masked !== result) replace('redact-emails', result, masked)
    return masked
  }

  function text(value: string, key: string, output: boolean, path?: string) {
    if (path !== undefined) {
      return replace('stub-file-reads', value, {
        type: 'file_read_stub', path: clean(path, 'path'), bytes: Buffer.byteLength(value),
        lines: countLines(value), sha256: sha256(value),
      })
    }
    const original = value
    if (value.includes(';') && /;base64,/i.test(value)) {
      const stubbed = value.replace(dataUrl, (_, media, data) => JSON.stringify(image(data, media)))
      if (stubbed !== value) replace('stub-images', value, stubbed)
      value = stubbed
    }
    const binary = stubBinaryRuns(value)
    if (binary !== value) replace('stub-images', value, binary)
    value = binary
    const result = clean(value, key)
    if (output && !deferTrim && Buffer.byteLength(result) > trimLimit) {
      return replace('trim-long-output', result, trim([result], original)[0]) as string
    }
    return result
  }

  let deferTrim = 0
  function trimBlocks(before: unknown[], after: unknown[]) {
    const texts = after.map(blockText)
    const kept = texts.filter(text => text !== undefined)
    if (kept.reduce((sum, text) => sum + Buffer.byteLength(text), 0) <= trimLimit) return after
    const trimmed = trim(kept, before.map(blockText).filter(text => text !== undefined).join(''))
    let next = 0
    const result = after.flatMap((item, i) => {
      if (texts[i] === undefined) return [item]
      const text = trimmed[next++]
      if (text === undefined) return []
      if (text === texts[i]) return [item]
      return [typeof item === 'string' ? text : { ...item as Fields, text }]
    })
    return replace('trim-long-output', after, result) as unknown[]
  }

  function visit(value: unknown, key = '', output = false, path?: string, inheritedMedia?: string): unknown {
    if (typeof value === 'string') return text(value, key, output, path)
    if (Array.isArray(value)) {
      const blocks = output && path === undefined
      let copy: unknown[] | undefined
      value.forEach((item, i) => {
        const deferred = blocks && blockText(item) !== undefined
        if (deferred) deferTrim++
        const next = visit(item, key, output, path, inheritedMedia)
        if (deferred) deferTrim--
        if (next !== item) (copy ??= value.slice())[i] = next
      })
      return blocks ? trimBlocks(value, copy ?? value) : copy ?? value
    }
    if (!object(value)) return value

    const type = value.type
    if (type === 'tool_result') {
      output = true
      if (!value.is_error) {
        const id = value.tool_use_id
        path = (typeof id === 'string' ? readPaths.get(id) : undefined) ?? (single === value ? mirrorPath : undefined)
        if (!path && typeof id === 'string') (line.unresolved ??= []).push(id)
      }
    }
    if (value === file && mirrorPath) {
      output = true
      path = mirrorPath
    }

    const attachment = (key === 'attachment' || value === root && type === 'attachment') && type !== 'queued_command'
    const mediaType = payloadType(value, inheritedMedia)
    const fields = Object.keys(value)
    let copy: Fields | undefined
    for (const field of fields) {
      const child = value[field]
      if (field === 'encrypted_content' || (field === 'signature' && type === 'thinking')) {
        const bytes = Buffer.byteLength(JSON.stringify(child)) + field.length + 3 + Number(fields.length > 1)
        count('drop-signatures', bytes, 0)
        delete (copy ??= { ...value })[field]
        continue
      }
      if (typeof child === 'string' && isPayload(value, key, field, child, mediaType)) {
        const url = wholeDataUrl.exec(child)
        const stub = image(url?.[2] ?? child, url?.[1] ?? mediaType ?? 'application/octet-stream')
        ;(copy ??= { ...value })[field] = replace('stub-images', child, stub)
        continue
      }
      const isMirror = value === root && field === 'toolUseResult'
      const result = output && outputs.has(field)
      const childMedia = field === 'file' || field === 'source' || field === 'base64' ? mediaType : undefined
      let filtered = visit(child, field, result || isMirror, isMirror ? mirrorPath : result ? path : undefined, childMedia)
      if (attachment && field !== 'attachment' && (typeof filtered === 'string' || object(filtered) || Array.isArray(filtered))) {
        const data = JSON.stringify(filtered)
        const bytes = Buffer.byteLength(data)
        if ((typeof filtered === 'string' ? Buffer.byteLength(filtered) : bytes) > 2048) {
          const digest = sha256(data)
          line.blobs.push({ hash: digest, data })
          const ref = { type: 'archive_blob', sha256: digest, bytes }
          count('share-boilerplate', bytes, JSON.stringify(ref).length)
          filtered = ref
        }
      }
      if (filtered !== child) (copy ??= { ...value })[field] = filtered
    }
    if (type === 'tool_use' && typeof value.id === 'string' && typeof value.name === 'string'
      && readTools.has(value.name) && object(value.input)) {
      const inputPath = filePath(value.input)
      if (inputPath) line.reads.push([value.id, inputPath])
    }
    return copy ?? value
  }

  line.parsed = visit(root)
  if (record.isSidechain === true && record.type === 'assistant') {
    // Placeholder usage is priced on an output estimate taken from the logged line as the report reads it.
    const chars = estimatedChars(parseJsonlLine(raw))
    const parsed = line.parsed as Fields
    if (chars !== undefined && chars !== estimatedChars(parsed) && object(parsed.message)) {
      line.parsed = { ...parsed, message: { ...parsed.message, estimatedOutputChars: chars } }
    }
  }
  if (record.type === 'assistant' && line.parsed !== root) {
    // Redaction can change a command's name or split it; the report counts the names as logged.
    const names = bashCommandsOfEntry(root)
    const parsed = line.parsed as Fields
    if (names.length && JSON.stringify(names) !== JSON.stringify(bashCommandsOfEntry(parsed)) && object(parsed.message)) {
      line.parsed = { ...parsed, message: { ...parsed.message, pinnedBashCommands: names } }
    }
  }
  if (typeof record.type === 'string') line.kind = record.type
  if (line.parsed === root) {
    line.unchanged = true
    line.serialized = source
  } else {
    line.serialized = JSON.stringify(line.parsed)
  }
  return line
}

/**
 * Applies the current redaction to a line an older filter stored, field by field as
 * filterLine does. Other rules stay as that filter applied them. `blob` may replace an
 * archive_blob reference whose text changes the same way.
 */
export function redactStored(text: string, blob?: (ref: Fields) => Fields): string {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return text
  }
  const counts: Record<string, number> = {}
  const visit = (value: unknown, key: string): unknown => {
    if (typeof value === 'string') return redactEmails(redact(value, key, counts), counts)
    if (Array.isArray(value)) {
      const next = value.map(item => visit(item, key))
      return next.some((item, i) => item !== value[i]) ? next : value
    }
    if (!object(value)) return value
    let copy: Fields | undefined
    for (const [field, child] of Object.entries(value)) {
      const next = visit(child, field)
      if (next !== child) (copy ??= { ...value })[field] = next
    }
    const result = copy ?? value
    return blob && result.type === 'archive_blob' && typeof result.sha256 === 'string' ? blob(result) : result
  }
  let next = visit(root, '')
  if (next === root) return text
  // A placeholder call keeps the output estimate its stored text gave, as filterLine pins it from the logged line.
  if (object(root) && root.isSidechain === true && root.type === 'assistant' && object(next) && object(next.message)) {
    const chars = estimatedChars(root)
    if (chars !== undefined && chars !== estimatedChars(next)) next = { ...next, message: { ...next.message, estimatedOutputChars: chars } }
  }
  return JSON.stringify(next)
}

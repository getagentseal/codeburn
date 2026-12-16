import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { filterLine } from '../src/archive/filter.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const raw = (value: unknown) => Buffer.from(JSON.stringify(value))

function keep(value: unknown, reads = new Map<string, string>()) {
  const result = filterLine(raw(value), reads)
  const stored = JSON.parse(result.serialized!)
  expect(stored).toEqual(result.parsed)
  return { ...result, stored }
}

describe('archive line filter', () => {
  it('preserves all JSON roots, including falsey primitives, and redacts strings in arrays', () => {
    for (const value of [null, 0, false, true, '', 3.14, [], ['plain', 1, null]]) {
      expect(keep(value).stored).toEqual(value)
    }
    expect(keep('password=unsafe').stored).toBe('password=[redacted:assignment]')
    expect(keep(['token=unsafe', { type: 'api-request' }]).stored).toEqual([
      'token=[redacted:assignment]', { type: 'api-request' },
    ])
  })

  it('distinguishes malformed records from intentional drops and valid records named invalid', () => {
    const line = filterLine(Buffer.from('{"type":"user",'), new Map())
    expect(line.invalid).toBe(true)
    expect(line.serialized).toBeUndefined()
    expect(line.ruleDeltas).toEqual({})
    expect(filterLine(raw({ type: 'api-request' }), new Map()).invalid).toBeUndefined()
    expect(keep({ type: 'invalid' }).invalid).toBeUndefined()
  })

  it.each(['api-request', 'api-request-blob', 'api-request-shape', 'file-history-snapshot'])('drops %s only at the root', type => {
    for (const data of [{ type, payload: 'a'.repeat(5000) }, { nested: { type: 'text' }, type }]) {
      const result = filterLine(raw(data), new Map())
      expect(result.kind).toBe(type)
      expect(result.serialized).toBeUndefined()
      expect(result.ruleDeltas['drop-request-dumps']).toEqual({
        lines: 1, bytesIn: raw(data).length + 1, bytesKept: 0, bytesDropped: raw(data).length + 1,
      })
    }
    const assistant = { message: { type, content: 'hello' }, type: 'assistant' }
    expect(keep(assistant).stored).toEqual(assistant)
  })

  it('can discard a known dump without reading to the end', () => {
    expect(filterLine(Buffer.from(' { "type" : "api-request",'), new Map()).kind).toBe('api-request')
  })

  it('removes thinking signatures, keeps thinking and unrelated signatures', () => {
    const thinking = { type: 'thinking', thinking: 'consider edge cases' }
    const line = keep({ signature: 'metadata', content: [{ ...thinking, signature: 'x'.repeat(300) }] })
    expect(line.stored).toEqual({ signature: 'metadata', content: [thinking] })
    expect(line.ruleDeltas['drop-signatures']?.bytesDropped).toBeGreaterThan(300)
  })

  it('counts nested encrypted content and thinking signatures together', () => {
    const record = {
      encrypted_content: 'opaque',
      blocks: [{ encrypted_content: 'x'.repeat(100_000) }, { type: 'thinking', signature: 'sig', thinking: 'keep' }],
    }
    const line = keep(record)
    expect(line.stored).toEqual({ blocks: [{}, { type: 'thinking', thinking: 'keep' }] })
    expect(line.ruleDeltas['drop-signatures']).toEqual({
      lines: 1, bytesIn: raw(record).length - raw(line.stored).length, bytesKept: 0,
      bytesDropped: raw(record).length - raw(line.stored).length,
    })
  })

  it('hashes decoded image bytes in prompts, results, data URLs and mirrored files', () => {
    const data = Buffer.from('fake image').toString('base64')
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }
    const line = keep({
      message: { content: [image, { type: 'tool_result', content: [image] }] },
      url: 'data:image/png;base64,' + data,
      toolUseResult: { type: 'image', file: { type: 'image/png', base64: data, width: 40 } },
    })
    expect(line.serialized).not.toContain(data)
    const stub = { type: 'image_stub', sha256: sha('fake image'), bytes: 10, mediaType: 'image/png' }
    expect(line.stored.message.content[0].source.data).toEqual(stub)
    expect(line.stored.message.content[1].content[0].source.data).toEqual(stub)
    expect(JSON.parse(line.stored.url)).toEqual(stub)
    expect(line.stored.toolUseResult.file).toEqual({ type: 'image/png', base64: stub, width: 40 })
    expect(line.ruleDeltas['stub-images']?.lines).toBe(1)
  })

  it('stubs binary payloads before trimming, file-read filtering and attachment sharing', () => {
    const binary = Buffer.alloc(110_000, 0xff)
    const data = binary.toString('base64')
    const mediaType = 'application/pdf'
    const source = { type: 'base64', media_type: mediaType, data }
    const result = { type: 'tool_result', tool_use_id: 'read', content: [{ type: 'document', source }, { source: { data } }] }
    const line = keep({
      message: { content: [result] },
      toolUseResult: { type: 'pdf', file: { filePath: '/file', base64: data } },
      attachment: { nested: [{ mediaType, file: { base64: data } }] },
      url: 'data:application/pdf;base64,' + data,
    }, new Map([['read', '/file']]))
    const pdf = { type: 'image_stub', sha256: createHash('sha256').update(binary).digest('hex'), bytes: binary.length, mediaType }
    const unknown = { ...pdf, mediaType: 'application/octet-stream' }
    expect(line.stored.message.content[0].content[0].source.data).toEqual(pdf)
    expect(line.stored.message.content[0].content[1].source.data).toEqual(unknown)
    expect(line.stored.toolUseResult.file).toEqual({ filePath: '/file', base64: unknown })
    expect(line.stored.attachment.nested[0].file.base64).toEqual(pdf)
    expect(JSON.parse(line.stored.url)).toEqual(pdf)
    expect(line.blobs).toEqual([])
    expect(Object.keys(line.ruleDeltas)).toEqual(['stub-images'])
  })

  it('keeps ordinary data, source text and file metadata', () => {
    const record = { data: 'test', source: { data: 'plain text' }, file: { type: 'text/plain', data: 'hello world' } }
    expect(keep(record).stored).toEqual(record)
    const metadata = { source: { data: 'SOME_TEXT' }, file: { data: 'Version2' }, image: { type: 'image', source: 'https://example.test' } }
    expect(keep(metadata).stored).toEqual(metadata)
  })

  it('recognizes encoded files with text MIME types and explicit payload wrappers', () => {
    const text = 'x'.repeat(100_000)
    const data = Buffer.from(text).toString('base64')
    const stub = { type: 'image_stub', sha256: sha(text), bytes: text.length }
    const line = keep({
      source: { media_type: 'text/plain', data },
      file: { mimeType: 'application/pdf', base64: { data } },
      image: { type: 'image', source: data },
    })
    expect(line.stored.source.data).toEqual({ ...stub, mediaType: 'text/plain' })
    expect(line.stored.file.base64.data).toEqual({ ...stub, mediaType: 'application/pdf' })
    expect(line.stored.image.source).toEqual({ ...stub, mediaType: 'image/unknown' })
  })

  it('hashes the complete wrapped data URL in text and image blocks', () => {
    const url = 'data:image/png;base64,ZmFr\nZSBpbWFnZQ=='
    const line = keep({ text: url, type: 'image', data: url })
    expect(line.stored.data).toEqual({ type: 'image_stub', mediaType: 'image/png', bytes: 10, sha256: sha('fake image') })
    expect(JSON.parse(line.stored.text)).toEqual(line.stored.data)
  })

  it('stubs long known binary base64 runs in arbitrary text fields', () => {
    const binary = Buffer.alloc(5000, 0x41)
    Buffer.from('89504e470d0a1a0a', 'hex').copy(binary)
    const data = binary.toString('base64')
    const expected = { type: 'image_stub', mediaType: 'image/png', bytes: binary.length, sha256: createHash('sha256').update(binary).digest('hex') }
    const line = keep({ prompt: data, command: 'echo ' + data, stdout: data })
    expect(JSON.parse(line.stored.prompt)).toEqual(expected)
    expect(line.stored.command).toBe('echo ' + JSON.stringify(expected))
    expect(JSON.parse(line.stored.stdout)).toEqual(expected)
    expect(line.ruleDeltas['stub-images']?.lines).toBe(1)
  })

  it('recognizes AVIF, ELF and zstd signatures but leaves unknown data alone', () => {
    const make = (prefix: Buffer, offset = 0) => { const data = Buffer.alloc(5000, 0x41); prefix.copy(data, offset); return data.toString('base64') }
    expect(JSON.parse(keep({ text: make(Buffer.from('....ftypavif')) }).stored.text).mediaType).toBe('image/avif')
    expect(JSON.parse(keep({ text: make(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) }).stored.text).mediaType).toBe('application/x-elf')
    expect(JSON.parse(keep({ text: make(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])) }).stored.text).mediaType).toBe('application/zstd')
    const unknown = Buffer.alloc(5000, 0x41).toString('base64')
    expect(keep({ text: unknown }).stored.text).toBe(unknown)
    expect(keep({ text: Buffer.alloc(3072, 0x41).toString('base64') }).stored.text).toBe(Buffer.alloc(3072, 0x41).toString('base64'))
  })

  it('does not decode short base64 runs inside a long ordinary message', () => {
    const shortPng = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')
    const text = 'ordinary ' + 'word '.repeat(1000) + shortPng
    expect(keep({ text }).stored.text).toBe(text)
    expect(keep({ text: 'x'.repeat(4096) }).stored.text).toBe('x'.repeat(4096))
  })

  it('does not trim output that becomes short after redaction', () => {
    const line = keep({ type: 'tool_result', content: 'password=' + 'x'.repeat(20_000) })
    expect(line.stored.content).toBe('password=[redacted:assignment]')
    expect(line.ruleDeltas['trim-long-output']).toBeUndefined()
  })

  it('uses the pre-redaction value in a trim marker when redaction expands it', () => {
    const output = 'token=x ' + 'a'.repeat(16_376)
    const line = keep({ type: 'tool_result', content: output })
    const marker = line.stored.content.match(/\[trimmed bytes=(\d+) sha256=([^\]]+)\]/)
    expect(marker?.[1]).toBe(String(Buffer.byteLength(output)))
    expect(marker?.[2]).toBe(sha(output))
    expect(Buffer.byteLength(line.stored.content.replace(/\n\[trimmed[^\n]+\]\n/, ''))).toBeLessThanOrEqual(16_384)
  })

  it('uses original bytes when a long embedded data URL is stubbed before trimming', () => {
    const binary = Buffer.alloc(12_000, 0x41)
    Buffer.from('89504e470d0a1a0a', 'hex').copy(binary)
    const output = 'data:image/png;base64,' + binary.toString('base64') + ' ' + 'z'.repeat(8_000)
    const line = keep({ type: 'tool_result', content: output })
    expect(line.stored.content).not.toContain(binary.toString('base64'))
  })

  it('handles short, wrapped and URL-encoded binary fields in arbitrary nesting', () => {
    const data = Buffer.from('binary').toString('base64')
    const mediaType = 'application/pdf'
    const url = 'data:application/pdf;charset=binary;base64,' + data
    const stub = { type: 'image_stub', mediaType, bytes: 6, sha256: sha('binary') }
    const line = keep({ nested: [
      { source: { mime_type: mediaType, data } },
      { file: { base64: url } },
      { mimeType: mediaType, base64Data: data.slice(0, 4) + '\n' + data.slice(4) },
      { mediaType: 'image/jpeg', imageBase64: data },
      'before ' + url + ' after',
    ] })
    expect(line.stored.nested).toEqual([
      { source: { mime_type: mediaType, data: stub } },
      { file: { base64: stub } },
      { mimeType: mediaType, base64Data: stub },
      { mediaType: 'image/jpeg', imageBase64: { ...stub, mediaType: 'image/jpeg' } },
      'before ' + JSON.stringify(stub) + ' after',
    ])
  })

  it('shares large attachment payloads after redaction, preserving metadata and queued prompts', () => {
    const content = 'x'.repeat(2048)
    const attachment = { type: 'instructions', path: '/note', content }
    expect(keep({ type: 'attachment', attachment }).blobs).toHaveLength(0)
    const prompt = { attachment: { type: 'queued_command', prompt: content + '!' } }
    expect(keep(prompt).stored).toEqual(prompt)
    function store(password: string) {
      return keep({ type: 'attachment', attachment: { ...attachment, content: content + ' password=' + password } })
    }
    const line = store('synthetic1')
    expect(line.stored).toEqual(store('synthetic2').stored)
    expect(JSON.stringify(line)).not.toContain('synthetic1')
    const data = JSON.stringify(content + ' password=[redacted:assignment]')
    expect(line.blobs).toEqual([{ hash: sha(data), data }])
    expect(line.stored.attachment).toEqual({
      ...attachment, content: { type: 'archive_blob', sha256: sha(data), bytes: Buffer.byteLength(data) },
    })
    expect(line.ruleDeltas['share-boilerplate']?.bytesDropped).toBeGreaterThan(0)
  })

  it('links reads across frames without changing input state, preserving failed reads', () => {
    const read = { type: 'tool_use', name: 'Read', id: 'tool', input: { file_path: '/note' } }
    const state = new Map<string, string>()
    const { reads } = keep({ message: { content: [read] } }, state)
    expect(state.size).toBe(0)
    expect(reads).toEqual([['tool', '/note']])
    const content = 'one\n二\n'
    const result = { type: 'tool_result', tool_use_id: 'tool', content }
    expect(keep(result).unresolved).toEqual(['tool'])
    const line = keep({ message: { content: [result] } }, new Map(reads))
    expect(line.stored.message.content[0].content).toEqual({
      type: 'file_read_stub', path: '/note', bytes: 8, lines: 2, sha256: sha(content),
    })
    expect(line.ruleDeltas['stub-file-reads']?.lines).toBe(1)
    const failed = { ...result, is_error: true, content: 'failed to open file' }
    expect(keep(failed, new Map(reads)).stored).toEqual(failed)
  })

  it('stubs both copies of a file result, keeping metadata', () => {
    const content = 'private text'
    const line = keep({
      message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: content }] }] },
      toolUseResult: { type: 'text', file: { filePath: '/file', content, startLine: 3 } },
    })
    expect(line.serialized).not.toContain(content)
    expect(line.stored.toolUseResult.file).toMatchObject({ filePath: '/file', startLine: 3, content: { path: '/file' } })
  })

  it('matches a plain mirrored result to its Read without touching unrelated outputs', () => {
    const reads = new Map([['read', '/file']])
    const read = { type: 'tool_result', tool_use_id: 'read', content: 'raw bytes' }
    const line = keep({ toolUseResult: 'raw bytes', message: { content: [read] } }, reads)
    expect(line.serialized).not.toContain('raw bytes')
    const other = { type: 'tool_result', tool_use_id: 'run', content: 'test output' }
    const mixed = keep({
      message: { content: [read, other] },
      toolUseResult: { type: 'text', file: { filePath: '/file', content: 'raw bytes' } },
    }, reads)
    expect(mixed.stored.message.content[1]).toEqual(other)
  })

  it('trims long output at UTF-8 boundaries and keeps the original size and hash', () => {
    const head = 'a'.repeat(8191)
    const tail = 'b'.repeat(8191)
    const output = head + '😀removed😀' + tail
    const expected = head + '\n[trimmed bytes=' + Buffer.byteLength(output) + ' sha256=' + sha(output) + ']\n' + tail
    const short = 'a'.repeat(16384)
    const line = keep({
      message: { content: [{ type: 'tool_result', content: output }] },
      toolUseResult: { stdout: output, stderr: short },
    })
    expect(line.stored.message.content[0].content).toEqual(expected)
    expect(line.stored.toolUseResult).toEqual({ stdout: expected, stderr: short })
    expect(line.ruleDeltas['trim-long-output']?.lines).toBe(1)
  })

  it('trims the total of a block array once, keeping the first head and the last tail', () => {
    const texts = ['a'.repeat(9000), 'b'.repeat(9000), 'c'.repeat(9000)]
    const joined = texts.join('')
    const marker = '\n[trimmed bytes=' + joined.length + ' sha256=' + sha(joined) + ']\n'
    const stub = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
    const blocks = [{ type: 'text', text: texts[0] }, stub, { type: 'text', text: texts[1] }, { type: 'text', text: texts[2] }]
    const line = keep({
      message: { content: [{ type: 'tool_result', tool_use_id: 'mcp', content: blocks }] },
      toolUseResult: blocks,
    })
    for (const stored of [line.stored.message.content[0].content, line.stored.toolUseResult]) {
      expect(stored).toEqual([
        { type: 'text', text: 'a'.repeat(8192) + marker }, { ...stub, source: { ...stub.source, data: expect.any(Object) } },
        { type: 'text', text: 'c'.repeat(8192) },
      ])
      const kept = stored.filter((block: { text?: string }) => block.text).map((block: { text: string }) => block.text).join('')
      expect(Buffer.byteLength(kept)).toBe(16384 + marker.length)
    }
    expect(line.ruleDeltas['trim-long-output']?.lines).toBe(1)
  })

  it('places one marker inside a block that holds both cut points and keeps short block arrays', () => {
    const big = 'x'.repeat(20000)
    const line = keep({ message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'head' }, { type: 'text', text: big }, 'tail'] }] } })
    const original = 'head' + big + 'tail'
    const marker = '\n[trimmed bytes=' + original.length + ' sha256=' + sha(original) + ']\n'
    expect(line.stored.message.content[0].content).toEqual([
      { type: 'text', text: 'head' }, { type: 'text', text: 'x'.repeat(8188) + marker + 'x'.repeat(8188) }, 'tail',
    ])
    const short = [{ type: 'text', text: 'y'.repeat(8000) }, { type: 'text', text: 'z'.repeat(8000) }]
    expect(keep({ message: { content: [{ type: 'tool_result', content: short }] } }).stored.message.content[0].content).toEqual(short)
  })

  it('never modifies the parsed record and returns untouched lines as their input text', () => {
    const parse = JSON.parse
    const freeze = (value: unknown): unknown => {
      if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child)
      return Object.freeze(value)
    }
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => freeze(parse(text)))
    try {
      const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') + 'A'.repeat(5000)
      const record = {
        type: 'user',
        message: { content: [
          { type: 'thinking', thinking: 'keep', signature: 'x'.repeat(50) },
          { type: 'tool_result', tool_use_id: 'mcp', content: [{ type: 'text', text: 'p'.repeat(9000) }, { type: 'text', text: 'q'.repeat(9000) }] },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ] },
        toolUseResult: { stdout: 'token=not-a-real-secret-0000 ' + png },
        attachment: { type: 'instructions', content: 'r'.repeat(3000) },
      }
      const line = filterLine(raw(record), new Map())
      expect(line.unchanged).toBeUndefined()
      expect(Object.keys(line.ruleDeltas).sort()).toEqual(['drop-signatures', 'redact-secrets', 'share-boilerplate', 'stub-images', 'trim-long-output'])
      const text = ' {"type":"user","message":{"content":"plain"}}'
      const same = filterLine(Buffer.from(text), new Map())
      expect(same.unchanged).toBe(true)
      expect(same.serialized).toBe(text)
    } finally {
      spy.mockRestore()
    }
  })

  it('preserves long prompts, replies, commands, edits and metadata', () => {
    const text = 'x'.repeat(20000)
    const line = {
      type: 'assistant', message: { type: 'message', content: [
        { type: 'text', text }, { type: 'tool_use', name: 'Bash', input: { command: text } },
        { type: 'tool_use', name: 'Edit', input: { file_path: '/file', old_string: text, new_string: text } },
      ] },
      toolUseResult: { filePath: '/file', oldString: text, newString: text, structuredPatch: [{ lines: [text] }] },
      metadata: { filePath: '/other', content: text },
    }
    expect(keep(line).stored).toEqual(line)
    expect(keep({ type: 'user', message: { content: text } }).stored.message.content).toBe(text)
  })
})

describe('archive redaction', () => {
  const secret = 'synthetic0123456789+/XYZ='
  it.each([
    ['long password', 'password=' + secret, 'password=[redacted:assignment]'],
    ['long token', 'access_token: ' + secret, 'access_token: [redacted:assignment]'],
    ['escaped JSON', '{\\"password\\":\\"' + secret + ' value\\",\\"n\\":1}', '{\\"password\\":\\"[redacted:assignment]\\",\\"n\\":1}'],
    ['environment export', "export AUTH_TOKEN='" + secret + " value'", "export AUTH_TOKEN='[redacted:assignment]'"],
    ['unquoted export', 'export AUTH_TOKEN=' + secret + '!@#%:._-; next', 'export AUTH_TOKEN=[redacted:assignment]; next'],
    ['connection string', 'Server=db;Uid=me;Pwd=' + secret + ';Port=80', 'Server=db;Uid=me;Pwd=[redacted:assignment];Port=80'],
    ['leading password', 'Pwd=' + secret + ';Server=db', 'Pwd=[redacted:assignment];Server=db'],
    ['braced password', 'Server=db;Password={abc;}}' + secret + '};Port=80', 'Server=db;Password={[redacted:assignment]};Port=80'],
    ['comma in export', 'export AUTH_TOKEN=abc,' + secret + '; next', 'export AUTH_TOKEN=[redacted:assignment]; next'],
    ['ordinary delimiter', 'token=' + secret + ',keep=one', 'token=[redacted:assignment],keep=one'],
  ])('redacts a %s without losing delimiters or nearby metadata', (_, input, expected) => {
    const line = keep({ text: input })
    expect(line.stored.text).toBe(expected)
    expect(line.redactions).toEqual({ assignment: 1 })
  })

  it('does not stop at an inner quote in a JSON-escaped assignment', () => {
    const text = JSON.stringify(JSON.stringify({ token: 'prefix "hidden" ' + secret, keep: 1 }))
    const line = keep({ text })
    expect(JSON.parse(JSON.parse(line.stored.text))).toEqual({ token: '[redacted:assignment]', keep: 1 })
  })

  it('redacts authorization headers in escaped JSON', () => {
    const text = JSON.stringify(JSON.stringify({ Authorization: 'Bearer ' + secret, keep: 1 }))
    const line = keep({ text })
    expect(JSON.parse(JSON.parse(line.stored.text))).toEqual({ Authorization: 'Bearer [redacted:bearer]', keep: 1 })
    expect(line.redactions).toEqual({ bearer: 1 })
  })

  it('removes private-key headers even when the body has already been removed', () => {
    const line = keep({ text: '-----BEGIN RSA PRIVATE KEY-----\n[removed]\nkeep' })
    expect(line.stored.text).toBe('[redacted:private-key]\n[removed]\nkeep')
    expect(line.redactions).toEqual({ 'private-key': 1 })
  })

  it('removes URL credentials, retaining the scheme, host, port and path', () => {
    const line = keep({ text: 'connect postgres+ssh://me:' + secret.replace('/', '%2F') + '@db:5432/name' })
    expect(line.stored.text).toBe('connect postgres+ssh://[redacted:url-credentials]@db:5432/name')
    expect(line.redactions).toEqual({ 'url-credentials': 1 })
  })

  it.each([
    ['private-key', '-----BEGIN OPENSSH PRIVATE KEY-----\nexample\n-----END OPENSSH PRIVATE KEY-----'],
    ['api-key', 'sk-' + 'a'.repeat(32)],
    ['github', 'ghp_' + 'b'.repeat(36)],
    ['github', 'github_pat_' + 'c'.repeat(36)],
    ['slack', 'xoxb-' + '123456789-abcde'],
    ['aws', 'AKIA' + 'A'.repeat(16)],
    ['google', 'AIza' + 'A'.repeat(35)],
    ['jwt', 'eyJabc123.eyJdef456.example'],
    ['bearer', 'Authorization: BEARER\tsensitive'],
    ['basic', 'authorization: basic YWJjOmRlZg=='],
    ['assignment', 'DB_PASSWORD="unsafe value"'],
    ['assignment', 'clientSecret: unsafe'],
    ['assignment', 'API_KEY=unsafe'],
    ['assignment', 'token=unsafe'],
  ])('redacts %s in arbitrary nesting', (kind, value) => {
    const line = keep({ message: { content: [{ text: value }] } })
    expect(line.redactions).toEqual({ [kind]: 1 })
    expect(line.stored.message.content[0].text).toContain('[redacted:' + kind + ']')
    expect(line.stored.message.content[0].text).not.toContain(value)
  })

  it('scrubs secondary fields and secrets in structured data', () => {
    const line = keep({
      toolUseResult: { stderr: 'password="unsafe [redacted:assignment]"', metadata: { access_token: 'unsafe' } },
      headers: { Authorization: 'Basic unsafe' }, message: { password: 'unsafe', apiKey: 'unsafe' },
    })
    expect(JSON.stringify(line)).not.toContain('unsafe')
    expect(line.redactions).toEqual({ assignment: 4, basic: 1 })
  })

  it('redacts a prefixed key in an authorization field without a scheme', () => {
    const line = keep({ Authorization: 'sk-' + 'k'.repeat(30) })
    expect(line.stored.Authorization).toBe('[redacted:api-key]')
  })

  it.each([
    ['.env punctuation', 'API_TOKEN=abc.def/foo+bar-_=;KEEP=yes', 'API_TOKEN=[redacted:assignment];KEEP=yes'],
    ['.env multiline punctuation', 'MODE=dev\nAPP_PASSWORD=alpha,beta&gamma!\nPORT=8080', 'MODE=dev\nAPP_PASSWORD=[redacted:assignment]\nPORT=8080'],
    ['YAML plain', 'password: multi word value\nkeep: yes', 'password: [redacted:assignment]\nkeep: yes'],
    ['YAML quoted', 'password: "multi word value"\nkeep: yes', 'password: "[redacted:assignment]"\nkeep: yes'],
    ['YAML block', 'password: |\n  first line\n  second line\nkeep: yes', 'password: |\n  [redacted:assignment]\nkeep: yes'],
    ['YAML block comment and trailing newline', 'password: | # inline\n  secret\nkeep: yes\n', 'password: | # inline\n  [redacted:assignment]\nkeep: yes\n'],
    ['shell escaped whitespace', 'export TOKEN=multi\\ word\\ value; next', 'export TOKEN=[redacted:assignment]; next'],
    ['connection spaces', 'Server=db;Password=multi word value;Port=80', 'Server=db;Password=[redacted:assignment];Port=80'],
    ['connection braces', 'Server=db;Password={multi word;value};Port=80', 'Server=db;Password={[redacted:assignment]};Port=80'],
    ['URL raw at', 'postgres://me:p@ss@db:5432/name', 'postgres://[redacted:url-credentials]@db:5432/name'],
    ['URL query delimiter', 'https://x.test?token=abc&keep=one', 'https://x.test?token=[redacted:assignment]&keep=one'],
  ] as const)('redacts a %s without losing delimiters or nearby metadata', (_, input, expected) => {
    const line = keep({ text: input })
    expect(line.stored.text).toBe(expected)
  })

  it('does not redact the following YAML line when an assignment is empty', () => {
    const text = 'password:\nkeep: yes\n'
    expect(keep({ text }).stored.text).toBe(text)
  })

  it.each(['password==literal', 'token === foo'])('preserves non-env assignment syntax: %s', text => {
    expect(keep({ text }).stored.text).toBe(text)
  })

  it('keeps shell and YAML siblings while handling connection PWD', () => {
    expect(keep({ text: 'export PATH=/bin' }).stored.text).toBe('export PATH=/bin')
    expect(keep({ text: 'password=abc && echo ok' }).stored.text).toBe('password=[redacted:assignment] && echo ok')
    expect(keep({ text: 'config:\n  password: |\n    secret\n  keep: yes' }).stored.text)
      .toBe('config:\n  password: |\n    [redacted:assignment]\n  keep: yes')
    expect(keep({ text: 'Server=db;PWD=abc;Uid=me' }).stored.text)
      .toBe('Server=db;PWD=[redacted:assignment];Uid=me')
  })

  it('handles tabbed YAML blocks, prefixed keys and a missing final newline', () => {
    const text = 'cfg:\n\tapi-password :   |\n\t\tsecret\n\tsibling: yes'
    expect(keep({ text }).stored.text).toBe('cfg:\n\tapi-password :   |\n\t\t[redacted:assignment]\n\tsibling: yes')
    expect(keep({ text: 'password: |\n  final secret' }).stored.text)
      .toBe('password: |\n  [redacted:assignment]')
  })

  it('redacts exported values containing comma and ampersand while retaining separators', () => {
    expect(keep({ text: 'export TOKEN=part1,part2&part3; echo safe' }).stored.text)
      .toBe('export TOKEN=[redacted:assignment]; echo safe')
  })

  it('stubs wrapped data URLs in scripts and ordinary output fields', () => {
    const data = Buffer.from('script image payload').toString('base64')
    const url = 'data:image/png;base64,' + data.slice(0, 8) + '\n' + data.slice(8)
    const stub = { type: 'image_stub', mediaType: 'image/png', bytes: 20, sha256: sha('script image payload') }
    const fields = Object.fromEntries(['script', 'text', 'command', 'stdout'].map(key => [key, 'before ' + url + ' after']))
    const line = keep(fields)
    for (const key of Object.keys(fields)) expect(line.stored[key]).toBe('before ' + JSON.stringify(stub) + ' after')
  })

  it('leaves ordinary text and token counts unchanged', () => {
    const line = {
      link: 'https://example.test:8080/a@b?token_count=123', query: 'ssh://user@host/path', shell: 'PWD=/folder; PWD=/another-folder',
      text: 'Basic authentication, bearer tokens, API key rotation, password reset and sk-test. task-description-123456.',
      input_tokens: 1234, token_count: '100', content: 'if (token === user.token) return true',
    }
    expect(keep(line).stored).toEqual(line)
  })
})

describe('archive redaction of real assignment shapes', () => {
  it.each([
    ['terminal password prompts', 'New password: \nRetype new password: \n'],
    ['a prompt with a host', "me@203.0.113.9's password: \nPermission denied, please try again."],
    ['a prompt with a default', 'SMTP user [ops]: \nSMTP password: \nError: denied'],
    ['strict comparisons', 'if(l!==void 0&&l.token===u)o.set(i,l);return e.secret===void 0?n:e.secret'],
    ['grep matches ending in a name', 'tools/config.py:394:    if not api_key:\ntools/config.py:420:        pass'],
    ['an empty query value', 'tg://login?token=\ntg://oauth?token=\n'],
    ['a token limit setting', 'max_tokens: 1000\nmaxTokens = 4096\nCHARS_PER_TOKEN = 4\ntoken_limit=8000'],
    ['price settings', '{"inputCostPerToken":0.000004,"outputCostPerToken":1.2e-5}\n  output_cost_per_token: 15e-6,'],
    ['type annotations', 'const sign = (token: string): string => token\n  apiKey: String?\n  api_key: str | None = None,\n  secret: number;'],
    ['references and calls', 'const token = await getToken()\napiKey = process.env.API_KEY\nsecret = os.environ["APP_SECRET"]\ntoken = daemon.token\npassword = getpass()'],
    ['shell references and placeholders', 'password: ${DB_PASSWORD}\nAPI_KEY=<your-key>\nsecret: xxxxxxxx\npassword: ********\ntoken: YOUR_TOKEN_HERE\ntoken: TOKEN,'],
    ['generics, indexing, workflow expressions and regex literals', 'const lastToken = useRef<number>(0)\ntoken = match[1]\n  API_KEY: ${{ secrets.API_KEY }}\nconst TOKEN = /^[0-9a-f]{64}$/'],
    ['short quoted literals and JSX props', '{ token: "s1", depth: 1 } apiKey: "k" <Pane refreshToken={refreshToken} />'],
    ['a password prompt in prose', 'Enter your password:\nThen press return.'],
  ])('keeps %s', (_, text) => {
    const line = keep({ type: 'user', toolUseResult: { stdout: text } })
    expect(line.stored.toolUseResult.stdout).toBe(text)
    expect(line.redactions).toEqual({})
  })

  it.each([
    ['a quoted literal in code', 'const secret = "not-a-real-secret-0000";', 'const secret = "[redacted:assignment]";'],
    ['a literal in a JSON-escaped tool input', 'tool_input = {password:\\"Ab3cD4eF5gH6\\"}', 'tool_input = {password:\\"[redacted:assignment]\\"}'],
    ['a letters-only .env value', 'PASSWORD=notarealvalue\nPORT=8080', 'PASSWORD=[redacted:assignment]\nPORT=8080'],
    ['a YAML value', 'db:\n  password: not-a-real-pass-0000\n  port: 5432', 'db:\n  password: [redacted:assignment]\n  port: 5432'],
    ['a long key in prose', '- API key: `abc0DEF1ghi2JKL3mno4PQR5stu6VWX7yz`', '- API key: [redacted:assignment]'],
  ])('still redacts %s', (_, input, expected) => {
    const line = keep({ type: 'user', toolUseResult: { stdout: input } })
    expect(line.stored.toolUseResult.stdout).toBe(expected)
    expect(line.redactions).toEqual({ assignment: 1 })
  })

  it('does not let an unclosed quote swallow the text after it', () => {
    const text = 'token: "' + 'code line\n'.repeat(200) + '" done'
    expect(keep({ text }).stored.text).toBe(text)
  })
})

describe('archive redaction of credentials in command-line auth flags', () => {
  const pass = 'Fixture0Pass9word'
  const token = 'fixture0token0value0123456789'
  it.each([
    ['curl -u', `curl -u admin:${pass} https://api.example.test`],
    ['curl -u quoted', `curl -u 'admin:${pass}' https://api.example.test`],
    ['curl -u attached', `curl -uadmin:${pass} https://api.example.test`],
    ['curl --user', `curl --user admin:${pass} https://api.example.test`],
    ['curl --user=', `curl --user=admin:${pass} https://api.example.test`],
    ['curl --proxy-user', `curl --proxy-user "admin:${pass}" https://api.example.test`],
    ['a key as the user name', `curl -u ${token}: https://api.example.test/v1/charges`],
    ['user:pass@ in a URL', `curl https://admin:${pass}@api.example.test/v1`],
    ['a git credential URL', `git clone https://oauth2:${token}@git.example.test/team/repo.git`],
    ['a git remote URL', `git remote set-url origin https://me:${token}@git.example.test/team/repo.git`],
    ['a git credential helper input', `printf 'protocol=https\\nhost=git.example.test\\nusername=me\\npassword=${pass}\\n' | git credential approve`],
    ['a bearer header', `curl -H "Authorization: Bearer ${token}" https://api.example.test`],
    ['a basic header', `curl -H 'Authorization: Basic ${Buffer.from('admin:' + pass).toString('base64')}' https://api.example.test`],
    ['a token header', `curl -H "Authorization: token ${token}" https://api.example.test`],
    ['a git extra header', `git -c http.extraHeader="Authorization: Bearer ${token}" fetch`],
    ['curl --oauth2-bearer', `curl --oauth2-bearer ${token} https://api.example.test`],
    ['--password=', `psql --password=${pass} -h db`],
    ['--password with a space', `tool login --password ${pass} --user me`],
    ['--token with a space', `cli deploy --token ${token}`],
    ['--api-key with a space', `cli query --api-key "${token}"`],
    ['mysql -p', `mysql -h db -u root -p${pass} shop`],
    ['mysql -p quoted', `mysql -u root -p'${pass}' shop`],
    ['mysqldump -p', `mysqldump -uroot -p${pass} shop > dump.sql`],
    ['sshpass -p', `sshpass -p ${pass} ssh me@host.example.test`],
    ['a registry login -p', `docker login -u me -p ${pass} registry.example.test`],
  ])('redacts credentials in command-line auth flags: %s', (_, command) => {
    const line = keep({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
    const stored = line.stored.message.content[0].input.command as string
    expect(stored).not.toContain(pass)
    expect(stored).not.toContain(token)
    expect(stored).not.toContain(Buffer.from('admin:' + pass).toString('base64'))
    expect(stored).toContain('[redacted:')
    const output = keep({ type: 'user', toolUseResult: { stdout: '$ ' + command + '\nok' } }).stored.toolUseResult.stdout as string
    expect(output).not.toContain(pass)
    expect(output).not.toContain(token)
  })

  it.each([
    ['unique sort', 'sort -u names.txt'],
    ['git add -u', 'git add -u && git commit -m done'],
    ['a numeric user and group', 'docker run -u 1000:1000 image'],
    ['shell references', 'curl -u "$API_USER:$API_PASS" https://api.example.test'],
    ['a prompt for the password', 'curl -u admin https://api.example.test'],
    ['mysql asking for the password', 'mysql -u root -p shop'],
    ['a password read from stdin', 'docker login --password-stdin -u me registry.example.test'],
    ['a token file', 'cli deploy --token-file ./token.txt'],
    ['a token from a variable', 'cli deploy --token $DEPLOY_TOKEN'],
    ['mkdir -p', 'mkdir -p build/output && cp -p a b'],
    ['a port map', 'docker run -p 8080:80 image'],
  ])('keeps %s', (_, command) => {
    const line = keep({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
    expect(line.stored.message.content[0].input.command).toBe(command)
    expect(line.redactions).toEqual({})
  })
})

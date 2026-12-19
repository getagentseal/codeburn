type Counts = Record<string, number>

const formats: [kind: string, prefix: string, pattern: RegExp][] = [
  ['private-key', '-----BEGIN ', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----)?/g],
  ['api-key', 'sk-', /\bsk-[a-zA-Z0-9_-]{12,}/g],
  ['github', 'gh[pousr]_|github_pat_', /\b(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]{12,}/g],
  ['slack', 'xox', /\bxox[a-z]-[a-zA-Z0-9-]{10,}/g],
  ['aws', 'AKIA|ASIA', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['google', 'AIza', /\bAIza[\w-]{25,}/g],
  ['jwt', 'eyJ', /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g],
]
const prefixes = new RegExp(formats.map(([, prefix]) => prefix).join('|'))

const name = /(?:password|passwd|secret|token|api[ _-]?key)/i
const connectionPassword = /;[ \t]*pwd(?![ \t]*=[ \t]*["']?\/)|\bpwd(?=[ \t]*=(?:[ \t]*\{|[^;\n]+;[ \t]*(?:server|uid|user id|driver|database|data source)[ \t]*=))/
const sensitive = new RegExp(name.source + '$', 'i')
const credentials = /((?<![\w+.-])[a-z][\w+.-]*:\/\/)[^/\s:?#@"']*:[^/\s?#"']*@/gi
// Nested JSON escapes both the backslash and the quote inside a quoted value.
const quoted = String.raw`(?<quote>(?<escape>\\*)["'])(?:(?!\k<quote>)(?:\k<escape>\\(?:\k<escape>[\\"']|[^\\"'])|[^\\\n])){0,1024}\k<quote>`
const braced = /(?<==[ \t]*)\{(?:[^}\n]|}})*\}(?=[ \t]*(?:;|$))/
const exported = /(?<=\bexport[ \t]+\w+=)(?:\\[^\r\n]|[^\\\s;"'|<>])+/
const assignment = new RegExp(
  '(?<prefix>(?:' + name.source + '|' + connectionPassword.source + ')' + String.raw`(?:\\*["'])?[ \t]*(?:=(?![=>])|:)[ \t]*)(?:`
  + [quoted, braced.source, exported.source, /[^\s,;"'&}]+/.source].join('|') + ')', 'gi',
)
const yamlName = '(?:[A-Za-z][\\w.-]*)?' + name.source
const yamlPlain = new RegExp('(^|\\n)([ \\t]*' + yamlName + '[ \\t]*:[ \\t]+)(?!["\\\'|>])([^\\r\\n]+)', 'gmi')
const yamlBlock = new RegExp('^([ \\t]*)' + yamlName + '[ \\t]*:[ \\t]*[|>][+-]?(?:[ \\t]+#.*)?[ \\t]*$', 'i')
const yamlBlockMarker = /:[ \t]*[|>]/
const lineIndent = /^[ \t]*/
const connectionPlain = /((?:^|;)[ \t]*(?:pwd|password)[ \t]*=[ \t]*)(?!["'{])([^;\r\n]*)(?=;|$)/gim
const envName = '(?:[A-Za-z_][\\w.-]*[_.-])?' + name.source
const envAssignment = new RegExp('(^|\\n)([ \\t]*' + envName + '[ \\t]*=[ \\t]*)(?![=>\\x22\\x27{}])([^ \\t\\r\\n;|]*?)(?=[ \\t\\r\\n;|]|$|,[A-Za-z_][A-Za-z0-9_.-]*[ \\t]*=)', 'gim')
const header = /(\bauthorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(bearer|basic|token)[ \t]+)[\w.+/~=-]+/gi
// Credentials given to command-line tools as flags: curl -u/--user, --password or --token with a
// space, the mysql family's attached -p, and -p for sshpass and registry logins.
const flagStart = String.raw`(?:^|[\s"'\x60(])`
const flagValue = String.raw`(["']?)((?![-<>|&;])[^\s"']+)\2`
const userFlag = new RegExp('(' + flagStart + String.raw`(?:-u|-U|--user|--proxy-user)(?:[ \t]*=[ \t]*|[ \t]+|(?=[^\s=-])))` + flagValue, 'g')
const secretFlag = new RegExp('(' + flagStart + String.raw`--?(?:[\w-]*[-_])?(?:password|passwd|pass|secret|token|bearer|api[-_]?key)[ \t]+)` + flagValue, 'gi')
const mysqlFlag = new RegExp(String.raw`(\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlshow|mysqlcheck|mysqlpump|mariadb(?:-dump|-admin)?)\b[^\n|;&]{0,256}?[ \t]-p)(?=[^\s])` + flagValue, 'g')
const passFlag = new RegExp(String.raw`(\b(?:sshpass|(?:docker|podman|nerdctl|helm|buildah|skopeo)(?:[ \t]+registry)?[ \t]+login)\b[^\n|;&]{0,256}?[ \t]-p[ \t]*)` + flagValue, 'g')
const marker = /^\[redacted:[\w-]+\]$/
// Values after a secret-like name that are code, types, numbers, references
// or placeholders, as found in source text, settings and tool output.
const codeValue = new RegExp('^(?:' + [
  String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?`,
  String.raw`(?:string|number|boolean|bool|str|int|float|any|unknown|object|void|null|nil|none|undefined|true|false|await|async|new|try|function|return|typeof|self|this)\??`,
  String.raw`\$\{?\w+\}?`, '<[^<>]*>', String.raw`\*+`, 'x{3,64}', String.raw`your[\w-]*`,
  String.raw`(?:process\.env|import\.meta\.env|os\.environ|os\.getenv)\b.*`,
  String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+`, String.raw`[\w$.]*[([<].*`, String.raw`\$\{\{.*`, '/.*', String.raw`\{(?!.*\}$).*`, '',
].join('|') + ')$', 'is')
const constantName = /^[A-Z][A-Z_]*$/
function plausible(value: string) {
  value = value.replace(/[;:,)\]]+$/, '')
  return !codeValue.test(value) && !constantName.test(value)
}

function redactFlags(value: string, mark: (kind: string) => string): string {
  const replace = (pattern: RegExp, keep: (secret: string) => boolean) => {
    value = value.replace(pattern, (match, prefix: string, quote: string, secret: string) => {
      if (marker.test(secret) || !keep(secret)) return match
      return prefix + quote + mark('flag-credentials') + quote
    })
  }
  replace(userFlag, secret => {
    const at = secret.indexOf(':')
    if (at < 0) return false
    const password = secret.slice(at + 1)
    // An empty password makes curl prompt for one, unless the user name is itself a key.
    return password ? plausible(password) : at >= 16 && plausible(secret.slice(0, at))
  })
  replace(secretFlag, plausible)
  replace(mysqlFlag, plausible)
  replace(passFlag, plausible)
  return value
}

function redactYamlBlocks(value: string, mark: (kind: string) => string): string {
  const parts = value.split(/(\r?\n)/)
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const line = parts[i] ?? ''
    const newline = parts[i + 1] ?? ''
    const header = yamlBlock.exec(line)
    if (!header || !newline) continue
    const baseIndent = header[1].length
    let j = i + 2
    let bodyIndent: string | undefined
    while (j < parts.length) {
      const body = parts[j] ?? ''
      const indent = lineIndent.exec(body)?.[0] ?? ''
      if (body.trim() && indent.length <= baseIndent) break
      if (body.trim() && !bodyIndent) bodyIndent = indent
      j += 2
    }
    if (!bodyIndent || j === i + 2) continue
    const endNewline = j < parts.length ? parts[j - 1] ?? '' : ''
    parts.splice(i + 1, j - i - 1, newline, bodyIndent + mark('assignment'), endNewline)
  }
  return parts.join('')
}

export function redact(value: string, key: string, counts: Counts): string {
  function mark(kind: string) {
    counts[kind] = (counts[kind] ?? 0) + 1
    return `[redacted:${kind}]`
  }

  if (!value || marker.test(value)) return value
  if (value.includes('\n') && yamlBlockMarker.test(value)) value = redactYamlBlocks(value, mark)
  if (sensitive.test(key)) return mark('assignment')
  if (/^authorization$/i.test(key)) {
    value = value.replace(/^(\s*(bearer|basic)[ \t]+)[\w.+/~=-]+/i, (_, prefix, scheme) => prefix + mark(scheme.toLowerCase()))
  }
  if (value.length < 6) return value
  if (value.includes('://') && value.includes('@')) {
    value = value.replace(credentials, (_, scheme) => scheme + mark('url-credentials') + '@')
  }
  if (value.includes('=') || value.includes(':')) {
    value = value.replace(header, (_, prefix, scheme) => prefix + mark(scheme.toLowerCase()))
  }
  if (value.includes('-')) value = redactFlags(value, mark)
  if (prefixes.test(value)) {
    for (const [kind, , pattern] of formats) value = value.replace(pattern, () => mark(kind))
  }
  if (value.includes('=') || value.includes(':')) {
    value = value.replace(connectionPlain, (match, prefix: string, secret: string) => {
      const connection = /(?:^|;)[ \t]*(?:server|data source|host|uid|user id|database|driver)[ \t]*=/i.test(value)
      if (!connection) return match
      if (!secret.trim() || marker.test(secret.trim())) return match
      return prefix + mark('assignment')
    })
    value = value.replace(envAssignment, (match, start: string, prefix: string, secret: string) => {
      if (!secret.trim() || marker.test(secret.trim()) || !plausible(secret.trim())) return match
      return start + prefix + mark('assignment')
    })
    value = value.replace(yamlPlain, (match, start: string, prefix: string, secret: string) => {
      if (!secret.trim() || marker.test(secret.trim()) || /^[|>][+-]?$/.test(secret.trim())) return match
      if (!plausible(secret.trim().split(/\s/)[0])) return match
      return start + prefix + mark('assignment')
    })
    value = value.replace(assignment, (match: string, ...args) => {
      const { prefix, quote = '' } = args.at(-1) as { prefix: string; quote?: string }
      const secret = match.slice(prefix.length)
      if (/^[|>][+-]?$/.test(secret.trim())) return match
      if (secret.startsWith('{') && secret.endsWith('}')) return prefix + '{' + mark('assignment') + '}'
      const inner = quote ? secret.slice(quote.length, -quote.length) : secret
      if (marker.test(inner) || !plausible(inner) || (quote && inner.length < 3)) return match
      return prefix + quote + mark('assignment') + quote
    })
  }
  return value
}

// An image's scale suffix (icon@2x.png, logo@1.5x.webp) is a file name, not an address.
const email = /(?<![\w.%+-])(?!git@)[\w.%+-]+@(?!\d+(?:\.\d+)?x\.[a-z0-9]+(?![\w-]))[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}(?![\w-])/gi

export function redactEmails(value: string, counts: Counts): string {
  if (!value.includes('@')) return value
  return value.replace(email, () => {
    counts.email = (counts.email ?? 0) + 1
    return '[redacted:email]'
  })
}

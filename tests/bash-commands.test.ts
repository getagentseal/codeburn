import { describe, it, expect } from 'vitest'
import { basename } from 'path'
import stripAnsi from 'strip-ansi'
import { extractBashCommands, isReadShapedBashCommand } from '../src/bash-utils.js'
import { BASH_TOOLS } from '../src/classifier.js'

describe('extractBashCommands', () => {
  it('extracts single command', () => {
    expect(extractBashCommands('git status')).toEqual(['git'])
  })

  it('extracts chained commands with &&', () => {
    expect(extractBashCommands('git add . && git commit -m "x"')).toEqual(['git', 'git'])
  })

  it('extracts chained commands with ;', () => {
    expect(extractBashCommands('ls; pwd')).toEqual(['ls', 'pwd'])
  })

  it('extracts piped commands', () => {
    expect(extractBashCommands('cat file | grep pattern')).toEqual(['cat', 'grep'])
  })

  it('filters out cd', () => {
    expect(extractBashCommands('cd /path && git status')).toEqual(['git'])
  })

  it('returns empty for cd only', () => {
    expect(extractBashCommands('cd /path')).toEqual([])
  })

  it('returns empty for empty string', () => {
    expect(extractBashCommands('')).toEqual([])
  })

  it('returns empty for whitespace only', () => {
    expect(extractBashCommands('   ')).toEqual([])
  })

  it('extracts basename from full path binary', () => {
    expect(extractBashCommands('/usr/bin/git status')).toEqual(['git'])
  })

  it('handles mixed separators', () => {
    expect(extractBashCommands('cd /x && npm install; npm run build | tee log')).toEqual(['npm', 'npm', 'tee'])
  })

  it('handles extra whitespace', () => {
    expect(extractBashCommands('  git   status  ')).toEqual(['git'])
  })

  it('handles command with quotes containing separators', () => {
    expect(extractBashCommands('echo "hello && world"')).toEqual(['echo'])
  })

  it('handles quoted separators followed by real separator', () => {
    expect(extractBashCommands('echo "hello && world" && git status')).toEqual(['echo', 'git'])
  })

  it('handles single-quoted separators', () => {
    expect(extractBashCommands("echo 'hello && world'")).toEqual(['echo'])
  })

  it('skips leading env var assignments', () => {
    expect(extractBashCommands('NODE_ENV=prod npm test')).toEqual(['npm'])
    expect(extractBashCommands('FOO=bar BAZ=qux ls -la')).toEqual(['ls'])
  })

  it('skips standalone true/false', () => {
    expect(extractBashCommands('true && git status')).toEqual(['git'])
    expect(extractBashCommands('false || echo done')).toEqual(['echo'])
    expect(extractBashCommands('true')).toEqual([])
  })

  it('handles env vars combined with chained commands', () => {
    expect(extractBashCommands('NODE_ENV=test npm test && git push')).toEqual(['npm', 'git'])
  })

  it('skips command wrapper prefixes', () => {
    expect(extractBashCommands('rtk git status')).toEqual(['git'])
    expect(extractBashCommands('sudo npm install')).toEqual(['npm'])
    expect(extractBashCommands('npx vitest --run')).toEqual(['vitest'])
  })

  it('skips prefix combined with env var assignment', () => {
    expect(extractBashCommands('DEBUG=1 rtk git status')).toEqual(['git'])
  })

  it('skips nested wrapper prefixes', () => {
    expect(extractBashCommands('sudo npx vitest --run')).toEqual(['vitest'])
  })

  it('skips prefix across chained commands', () => {
    expect(extractBashCommands('rtk git add . && rtk git commit -m "msg"')).toEqual(['git', 'git'])
  })

  it('keeps a standalone prefix with no following command', () => {
    expect(extractBashCommands('rtk')).toEqual(['rtk'])
    expect(extractBashCommands('sudo')).toEqual(['sudo'])
  })

  it('keeps prefix when the next token is a flag', () => {
    expect(extractBashCommands('nice -n 10 git push')).toEqual(['nice'])
  })

  it('skips env assignment that follows a wrapper prefix', () => {
    expect(extractBashCommands('sudo NODE_ENV=production node server.js')).toEqual(['node'])
    expect(extractBashCommands('time FOO=1 make build')).toEqual(['make'])
  })

  it('keeps prefix when the next token is quoted', () => {
    expect(extractBashCommands('npx "@angular/cli" new app')).toEqual(['npx'])
    expect(extractBashCommands("npx 'ts-node' script.ts")).toEqual(['npx'])
  })

  it('treats an unquoted newline as a command separator', () => {
    expect(extractBashCommands('git status\nnpm test')).toEqual(['git', 'npm'])
    expect(extractBashCommands('cd /tmp\nnpm test\nls')).toEqual(['npm', 'ls'])
    expect(extractBashCommands('ls\r\nwc -l')).toEqual(['ls', 'wc'])
    expect(extractBashCommands('echo a &&\n  echo b')).toEqual(['echo', 'echo'])
  })

  it('does not split on a newline inside quotes, a continuation or a heredoc body', () => {
    expect(extractBashCommands('git commit -m "a\nb"\nnpm test')).toEqual(['git', 'npm'])
    expect(extractBashCommands('ls \\\n -la')).toEqual(['ls'])
    expect(extractBashCommands('cat <<EOF\nrm -rf x\nEOF\nls')).toEqual(['cat', 'ls'])
    expect(extractBashCommands("cat <<-'EOF'\n\trm x\n\tEOF\npwd")).toEqual(['cat', 'pwd'])
    expect(extractBashCommands("cat <<EOF\nit's here\nEOF\nrm 'x'")).toEqual(['cat', 'rm'])
    expect(extractBashCommands('cat <<A <<B\na\nA\nrm x\nB\nls')).toEqual(['cat', 'ls'])
    expect(extractBashCommands('ls \\\r\n -la')).toEqual(['ls'])
  })

  it('splits after an escaped backslash and skips comment lines', () => {
    expect(extractBashCommands('echo a \\\\\nrm x')).toEqual(['echo', 'rm'])
    expect(extractBashCommands("# don't skip\ngit status\nnpm test # it's")).toEqual(['git', 'npm'])
  })

  it('treats a lone & as a command separator', () => {
    expect(extractBashCommands('npm run dev & sleep 5')).toEqual(['npm', 'sleep'])
    expect(extractBashCommands('node server.js &\ncurl localhost:3000')).toEqual(['node', 'curl'])
    expect(extractBashCommands('(npm run dev & npm test)')).toEqual(['npm', 'npm'])
    expect(extractBashCommands('make |& tee build.txt')).toEqual(['make', 'tee'])
    expect(extractBashCommands('sleep 5 &')).toEqual(['sleep'])
  })

  it('does not split at the & of a redirection, an escape, a quoted text or arithmetic', () => {
    expect(extractBashCommands('npm test 2>&1 | tail -5')).toEqual(['npm', 'tail'])
    expect(extractBashCommands('npm test &> out.txt')).toEqual(['npm'])
    expect(extractBashCommands('curl localhost/?a=1\\&b')).toEqual(['curl'])
    expect(extractBashCommands('curl "localhost/?a=1&b"')).toEqual(['curl'])
    expect(extractBashCommands('echo $(( (a + 1) & b ))')).toEqual(['echo'])
  })

  it('never takes a word of a quoted value for a command', () => {
    expect(extractBashCommands('TOKEN="my secret word" npm test')).toEqual(['npm'])
    expect(extractBashCommands("A='one two' B=\"three four\" node x.js")).toEqual(['node'])
    expect(extractBashCommands('TOKEN="a \\"b c\\" d" npm test')).toEqual(['npm'])
    expect(extractBashCommands('TOKEN=my\\ secret npm test')).toEqual(['npm'])
    expect(extractBashCommands('TOKEN="my secret\nword" npm test\nls')).toEqual(['npm', 'ls'])
    expect(extractBashCommands('TOKEN="my secret')).toEqual([])
    expect(extractBashCommands('"my secret text" | tee out.txt')).toEqual(['tee'])
    expect(extractBashCommands('TOKEN="a; secret')).toEqual([])
    expect(extractBashCommands("echo it\\'s 'x; secret'")).toEqual(['echo'])
    expect(extractBashCommands('grep my\\|secret notes.txt')).toEqual(['grep'])
  })

  it('skips PowerShell and ANSI-C quoted values, and text cut off inside a quote', () => {
    expect(extractBashCommands('$env:HOOK="https://host/hooks/secret"; npm test')).toEqual(['npm'])
    expect(extractBashCommands("rg $'can\\'t|secret' src && ls")).toEqual(['rg', 'ls'])
    expect(extractBashCommands('git commit -m "Fix \\"foo\\"; keep the API')).toEqual(['git'])
  })

  it('does not split at a separator between escaped quotes', () => {
    expect(extractBashCommands('curl -d "{\\"note\\":\\"hello; my secret\\"}" https://x.y && ls')).toEqual(['curl', 'ls'])
    expect(extractBashCommands('echo "C:\\\\dir\\\\"; ls')).toEqual(['echo', 'ls'])
  })

  it('names a program whose quoted path has a space', () => {
    expect(extractBashCommands('"/Users/jane doe/bin/tool" run')).toEqual(['tool'])
    expect(extractBashCommands('/opt/my\\ app/run now')).toEqual(['run'])
    expect(extractBashCommands('ls && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --version')).toEqual(['ls', 'Google Chrome'])
  })

  it('names a program by its file name for a Windows path read on another system', () => {
    expect(extractBashCommands('C:\\Users\\Sam\\client\\deploy.exe --dry-run')).toEqual(['deploy.exe'])
    expect(extractBashCommands('"C:\\Program Files\\nodejs\\node.exe" run.js')).toEqual(['node.exe'])
  })

  it('closes a Windows path that ends in a backslash', () => {
    expect(extractBashCommands('cd "C:\\my dir\\"; npm test')).toEqual(['npm'])
    expect(extractBashCommands('cd C:\\dir\\; npm test')).toEqual(['npm'])
    expect(extractBashCommands('ls "C:\\src\\"; Remove-Item "C:\\src\\old.txt"')).toEqual(['ls', 'Remove-Item'])
    expect(extractBashCommands('ls "$env:TEMP\\src\\"; Remove-Item ".\\old\\"')).toEqual(['ls', 'Remove-Item'])
  })

  it('names the command whose output a variable takes', () => {
    expect(extractBashCommands('SHA=$(git rev-parse HEAD)')).toEqual(['git'])
    expect(extractBashCommands('DIR=$(pwd)')).toEqual(['pwd'])
    expect(extractBashCommands('LOG=$(ls -t logs | head -1)')).toEqual(['ls', 'head'])
    expect(extractBashCommands('PID=$(pgrep node); kill $PID')).toEqual(['pgrep', 'kill'])
    expect(extractBashCommands('N=`wc -l a.txt`; DIR=`pwd`')).toEqual(['wc', 'pwd'])
    expect(extractBashCommands('OUT=$(sudo CI=1 /usr/bin/make test)')).toEqual(['make'])
    expect(extractBashCommands('SHA=$( git rev-parse HEAD ) && DIR=$( pwd)')).toEqual(['git', 'pwd'])
  })

  it('names the command after a variable that takes output, as after any other value', () => {
    expect(extractBashCommands('DIR=$(pwd) make')).toEqual(['make'])
    expect(extractBashCommands('TOKEN=$(cat token.txt) curl -s https://x.y')).toEqual(['curl'])
    expect(extractBashCommands('A=`pwd` B=$(ls | head -1)')).toEqual(['ls', 'head'])
    expect(extractBashCommands('BIN=$(pwd)/bin/tool')).toEqual(['pwd'])
  })

  it('reads a long run of "`" in a moment', () => {
    const started = performance.now()
    extractBashCommands('`'.repeat(100_000) + 'x')
    expect(performance.now() - started).toBeLessThan(1500)
  })

  it('still skips a value that runs no command', () => {
    expect(extractBashCommands('NEXT=$((COUNT+1)) npm test')).toEqual(['npm'])
    expect(extractBashCommands('KEY=$(<key.txt) npm test')).toEqual(['npm'])
    expect(extractBashCommands('DIR="$(pwd)" npm test')).toEqual(['npm'])
  })

  it('names the command that opens a subshell', () => {
    expect(extractBashCommands('(npm test)')).toEqual(['npm'])
    expect(extractBashCommands('(pwd)')).toEqual(['pwd'])
    expect(extractBashCommands('(cd ui && npm test)')).toEqual(['npm'])
    expect(extractBashCommands('(PORT=3917 node server.js &); ls')).toEqual(['node', 'ls'])
    expect(extractBashCommands('time (npm test)')).toEqual(['npm'])
    expect(extractBashCommands('(cd api && SHA=$(git rev-parse HEAD)) && pwd')).toEqual(['git', 'pwd'])
  })

  it('drops the ")" or "`" that ends a subshell or a command\'s output from the last name', () => {
    expect(extractBashCommands('(cd api && ls | sort) && pwd')).toEqual(['ls', 'sort', 'pwd'])
    expect(extractBashCommands('COUNT=$(cat a.txt | sort | uniq)')).toEqual(['cat', 'sort', 'uniq'])
    expect(extractBashCommands('kill $(pgrep node | sort)')).toEqual(['kill', 'sort'])
    expect(extractBashCommands('LAST=`ls | sort`')).toEqual(['ls', 'sort'])
    expect(extractBashCommands('FILES=$(\n  git diff --name-only\n  git ls-files\n)')).toEqual(['git', 'git'])
  })

  it('names the command that follows "do", "then" or "else"', () => {
    expect(extractBashCommands('for i in 1 2; do npm test | grep fail; done')).toEqual(['for', 'npm', 'grep', 'done'])
    expect(extractBashCommands('if [ -f a.txt ]; then cat a.txt; else touch a.txt; fi')).toEqual(['[', 'cat', 'touch', 'fi'])
    expect(extractBashCommands('for f in *.md; do\n  wc -l "$f"\ndone')).toEqual(['for', 'do', 'wc', 'done'])
    expect(extractBashCommands('for f in a b; do SIZE=$(stat -f %z $f); done')).toEqual(['for', 'stat', 'done'])
    expect(extractBashCommands('for p in 1 2; do "$BIN" merge $p; done')).toEqual(['for', '$BIN', 'done'])
    expect(extractBashCommands('while true; do date; sleep 5; done')).toEqual(['date', 'sleep', 'done'])
  })

  it('names the command that "if", "while", "until" or "!" tests', () => {
    expect(extractBashCommands('if grep -q TODO a.txt; then echo found; fi')).toEqual(['grep', 'echo', 'fi'])
    expect(extractBashCommands('while read -r line; do echo "$line"; done < a.txt')).toEqual(['read', 'echo', 'done'])
    expect(extractBashCommands('until curl -sf localhost:3000; do sleep 1; done')).toEqual(['curl', 'sleep', 'done'])
    expect(extractBashCommands('if ! git diff --quiet; then npm test; elif make check; then ls; fi')).toEqual(['git', 'npm', 'make', 'ls', 'fi'])
    expect(extractBashCommands('! grep -q x a.txt && ls')).toEqual(['grep', 'ls'])
    expect(extractBashCommands('(if npm test; then git push; fi)')).toEqual(['npm', 'git', 'fi'])
  })

  it('names the command that opens a group', () => {
    expect(extractBashCommands('{ npm test; npm run build; } > out.log')).toEqual(['npm', 'npm', '}'])
    expect(extractBashCommands('( npm test )')).toEqual(['npm'])
    expect(extractBashCommands('git pull || { git stash; git pull; }')).toEqual(['git', 'git', 'git', '}'])
  })

  it('leaves a word of the shell alone when no command follows it', () => {
    expect(extractBashCommands('if\n  npm test\nthen\n  ls\nfi')).toEqual(['if', 'npm', 'then', 'ls', 'fi'])
    expect(extractBashCommands('echo do it; ls then')).toEqual(['echo', 'ls'])
    expect(extractBashCommands('if (( n > 1 )); then ls; fi')).toEqual(['if', 'ls', 'fi'])
    expect(extractBashCommands('while ((i<5)); do ((i++)); done')).toEqual(['while', 'do', 'done'])
  })

  it('takes no redirect after such a word for a command', () => {
    expect(extractBashCommands('if npm test; then >&2 echo bad; fi')).toEqual(['npm', 'then', 'fi'])
    expect(extractBashCommands('for f in a b; do >"$f"; done')).toEqual(['for', 'do', 'done'])
    expect(extractBashCommands('{ 2>/dev/null ls; }')).toEqual(['{', '}'])
  })

  it('takes no part of a PowerShell condition for a command', () => {
    expect(extractBashCommands('if ($x -eq 1) { ls }')).toEqual(['if'])
    expect(extractBashCommands('if (-not (Test-Path out)) { mkdir out }; npm test')).toEqual(['if', 'npm'])
    expect(extractBashCommands('while ($true) { npm test; sleep 5 }')).toEqual(['while', 'sleep'])
    expect(extractBashCommands('do { npm test } while ($LASTEXITCODE)')).toEqual(['npm'])
  })

  it('names the first command of a function, not the function', () => {
    expect(extractBashCommands('build() { npm run build; }; build')).toEqual(['npm', '}', 'build'])
    expect(extractBashCommands('t(){ curl -s "$1"; }; t a')).toEqual(['curl', '}', 't'])
    expect(extractBashCommands('build () { npm run build; }')).toEqual(['npm', '}'])
    expect(extractBashCommands('build (){ npm run build; }')).toEqual(['npm', '}'])
    expect(extractBashCommands('f() (cd ui && npm test)')).toEqual(['npm'])
    expect(extractBashCommands('f() ls -la')).toEqual(['ls'])
    expect(extractBashCommands('f(){ CI=1 sudo make install; }')).toEqual(['make', '}'])
    expect(extractBashCommands('(f() { npm test; }; f)')).toEqual(['npm', '}', 'f'])
    expect(extractBashCommands('OUT=$(f(){ git status; }; f)')).toEqual(['git', '}', 'f'])
    expect(extractBashCommands('f() { if npm test; then ls; fi; }')).toEqual(['npm', 'ls', 'fi', '}'])
  })

  it('names nothing for the line that opens a function whose body starts on the next', () => {
    expect(extractBashCommands('build() {\n  npm run build\n}\nbuild')).toEqual(['{', 'npm', '}', 'build'])
    expect(extractBashCommands('build(){\n  npm run build\n}')).toEqual(['{', 'npm', '}'])
    expect(extractBashCommands('build()\n{\n  npm run build\n}')).toEqual(['{', '{', 'npm', '}'])
  })

  it('takes no redirect or arithmetic in a function for a command', () => {
    expect(extractBashCommands('f(){ >&2 echo bad; }')).toEqual(['{', '}'])
    expect(extractBashCommands('f() { ((n++)); }')).toEqual(['{', '}'])
    expect(extractBashCommands('f() ((n++)); f')).toEqual(['{', 'f'])
    expect(extractBashCommands('f() > out.txt')).toEqual(['{'])
  })

  it('leaves a function that opens with "function" as it was, which is also how PowerShell writes one', () => {
    expect(extractBashCommands('function build { npm run build; }')).toEqual(['function', '}'])
    expect(extractBashCommands('function build() { npm run build; }')).toEqual(['function', '}'])
    expect(extractBashCommands('function build () { npm run build; }')).toEqual(['function', '}'])
    expect(extractBashCommands('function() { npm run build; }')).toEqual(['function()', '}'])
    expect(extractBashCommands('function Get-X { Param($a) ls }')).toEqual(['function'])
    expect(extractBashCommands('function Add { $args[0] + $args[1] }; Add 1 2')).toEqual(['function', 'Add'])
  })

  it('leaves "()" alone where it opens no function', () => {
    expect(extractBashCommands('rg () src')).toEqual(['rg'])
    expect(extractBashCommands('ls foo()')).toEqual(['ls'])
    expect(extractBashCommands('$obj.Run()')).toEqual(['$obj.Run()'])
    expect(extractBashCommands('arr=() ls')).toEqual(['ls'])
  })

  it('keeps a ")" that closes nothing', () => {
    expect(extractBashCommands('"/opt/tool (beta)" run')).toEqual(['tool (beta)'])
    expect(extractBashCommands('case $1 in\n  build) npm run build ;;\nesac')).toEqual(['case', 'build)', 'esac'])
  })
})

describe('BASH_TOOLS', () => {
  it('recognizes Bash', () => { expect(BASH_TOOLS.has('Bash')).toBe(true) })
  it('recognizes BashTool', () => { expect(BASH_TOOLS.has('BashTool')).toBe(true) })
  it('rejects unknown tools', () => { expect(BASH_TOOLS.has('Read')).toBe(false) })
})

// Regression coverage for the quadratic -> linear separator-matching rewrite.
// The old regex (/\s*(?:&&|;|\|)\s*/g, and the equivalent split form) is kept
// here verbatim as a reference so new/old output can be diffed on tricky inputs.
describe('separator regex fix: parity with pre-fix implementation', () => {
  function stripQuotedStringsRef(command: string): string {
    return command.replace(/"[^"]*"|'[^']*'/g, match => ' '.repeat(match.length))
  }

  const COMMAND_PREFIXES_REF = new Set([
    'sudo', 'doas',
    'npx', 'bunx',
    'time',
    'nice', 'nohup', 'stdbuf',
    'rtk',
  ])

  const READ_ONLY_BASH_REF = new Set([
    'rg', 'grep', 'egrep', 'fgrep', 'ag',
    'cat', 'head', 'tail', 'less', 'more',
    'ls', 'find', 'fd', 'tree',
    'wc', 'stat', 'file', 'du', 'df',
    'which', 'type', 'pwd', 'printenv', 'env',
    'readlink', 'realpath', 'basename', 'dirname',
    'jq', 'diff',
  ])

  const GIT_READ_SUBCOMMANDS_REF = new Set([
    'log', 'diff', 'status', 'show', 'blame', 'grep',
    'shortlog', 'describe', 'rev-parse', 'ls-files',
  ])

  function extractBashCommandsOld(rawCommand: string): string[] {
    if (!rawCommand || !rawCommand.trim()) return []

    const command = stripAnsi(rawCommand)
    const stripped = stripQuotedStringsRef(command)

    const separatorRegex = /\s*(?:&&|;|\|)\s*/g
    const separators: Array<{ start: number; end: number }> = []
    let match: RegExpExecArray | null

    while ((match = separatorRegex.exec(stripped)) !== null) {
      separators.push({ start: match.index, end: match.index + match[0].length })
    }

    const ranges: Array<[number, number]> = []
    let cursor = 0
    for (const sep of separators) {
      ranges.push([cursor, sep.start])
      cursor = sep.end
    }
    ranges.push([cursor, command.length])

    const commands: string[] = []
    for (const [start, end] of ranges) {
      const segment = command.slice(start, end).trim()
      if (!segment) continue

      const tokens = segment.split(/\s+/)
      let i = 0
      while (i < tokens.length) {
        if (/^\w+=/.test(tokens[i]!)) { i++; continue }
        const next = tokens[i + 1]
        if (
          next !== undefined &&
          COMMAND_PREFIXES_REF.has(basename(tokens[i]!)) &&
          !next.startsWith('-') &&
          !/["']/.test(next)
        ) { i++; continue }
        break
      }
      const base = i < tokens.length ? basename(tokens[i]!) : ''

      if (base && base !== 'cd' && base !== 'true' && base !== 'false') {
        commands.push(base)
      }
    }

    return commands
  }

  function isReadShapedBashCommandOld(rawCommand: string): boolean {
    if (!rawCommand || !rawCommand.trim()) return false
    const stripped = stripQuotedStringsRef(stripAnsi(rawCommand))
    const segments = stripped.split(/\s*(?:&&|;|\|)\s*/)
    let sawCommand = false
    for (const segment of segments) {
      const trimmed = segment.trim()
      if (!trimmed) continue
      const tokens = trimmed.split(/\s+/)
      let i = 0
      while (i < tokens.length && (/^\w+=/.test(tokens[i]!) || COMMAND_PREFIXES_REF.has(basename(tokens[i]!)))) i++
      const base = i < tokens.length ? basename(tokens[i]!) : ''
      if (!base) continue
      sawCommand = true
      if (base === 'git') {
        const sub = tokens[i + 1]
        if (!sub || !GIT_READ_SUBCOMMANDS_REF.has(sub)) return false
        continue
      }
      if (!READ_ONLY_BASH_REF.has(base)) return false
    }
    return sawCommand
  }

  function buildWhitespaceHeavyCommand(): string {
    const parts: string[] = []
    for (let i = 0; i < 10; i++) parts.push('git' + ' '.repeat(2000) + 'status')
    return parts.join(' && ')
  }

  const TRICKY_INPUTS: string[] = [
    'echo "a && b" && ls',
    "foo 'x;y';bar",
    'cat <<EOF\n   some     text   with     lots   of   whitespace   \n\n\nEOF\n   &&   ls -la',
    'echo a\r\n&&\tls',
    'foo\t;\tbar',
    'a ; ; b',
    'a|b',
    '&& ls',
    'ls &&',
    '; ls ;',
    buildWhitespaceHeavyCommand(),
    'echo a && ls',
    'foo ; bar',
    '',
    '   ',
    '[31mls[0m && [32mpwd[0m',
    '[31mgit[0m status',
  ]

  it('extractBashCommands matches the old implementation across tricky separator inputs', () => {
    for (const input of TRICKY_INPUTS) {
      expect(extractBashCommands(input)).toEqual(extractBashCommandsOld(input))
    }
  })

  it('isReadShapedBashCommand matches the old implementation across tricky separator inputs', () => {
    for (const input of TRICKY_INPUTS) {
      expect(isReadShapedBashCommand(input)).toBe(isReadShapedBashCommandOld(input))
    }
  })

  it('runs the whitespace-heavy command in well under 50ms (old form is quadratic)', () => {
    const big = buildWhitespaceHeavyCommand()
    const t0 = Date.now()
    extractBashCommands(big)
    expect(Date.now() - t0).toBeLessThan(50)
  })
})

describe('isReadShapedBashCommand (#941)', () => {
  it('accepts single read commands and read-only git subcommands', () => {
    expect(isReadShapedBashCommand('rg -n "x" src/')).toBe(true)
    expect(isReadShapedBashCommand('cat file.ts')).toBe(true)
    expect(isReadShapedBashCommand('git log --oneline -5')).toBe(true)
    expect(isReadShapedBashCommand('git diff HEAD~1')).toBe(true)
    expect(isReadShapedBashCommand('VAR=1 sudo head -c 100 f')).toBe(true)
  })

  it('accepts pipelines where every segment reads', () => {
    expect(isReadShapedBashCommand('grep -r "x" src | head -20')).toBe(true)
    expect(isReadShapedBashCommand('git log --oneline && git status')).toBe(true)
  })

  it('rejects any mutating or unknown segment', () => {
    expect(isReadShapedBashCommand('npm test')).toBe(false)
    expect(isReadShapedBashCommand('sed -i s/a/b/ x.ts')).toBe(false)
    expect(isReadShapedBashCommand('cat x && rm -rf dist')).toBe(false)
    expect(isReadShapedBashCommand('git commit -m "x"')).toBe(false)
    expect(isReadShapedBashCommand('git branch new-branch')).toBe(false)
    expect(isReadShapedBashCommand('git')).toBe(false)
    expect(isReadShapedBashCommand('')).toBe(false)
    expect(isReadShapedBashCommand('   ')).toBe(false)
  })

  it('is not fooled by read-command names inside quoted strings', () => {
    expect(isReadShapedBashCommand('echo "cat file"')).toBe(false)
  })

  it('sees a mutation on a later line', () => {
    expect(isReadShapedBashCommand('cat x\nsed -i s/a/b/ f.ts')).toBe(false)
    expect(isReadShapedBashCommand('ls\nrm -rf dist')).toBe(false)
    expect(isReadShapedBashCommand('git log\ngit commit -m "x"')).toBe(false)
  })

  it('sees a mutation after a command left running', () => {
    expect(isReadShapedBashCommand('cat a.ts & rm b.ts')).toBe(false)
    expect(isReadShapedBashCommand('cat a.ts & cat b.ts & wc -l c.ts')).toBe(true)
    expect(isReadShapedBashCommand('cat a.ts &')).toBe(true)
  })

  it('accepts several read lines and ignores a heredoc body', () => {
    expect(isReadShapedBashCommand('ls\npwd\n')).toBe(true)
    expect(isReadShapedBashCommand('cat <<EOF\nrm -rf x\nEOF')).toBe(true)
    expect(isReadShapedBashCommand('cat <<< "x"\nrm -rf y')).toBe(false)
    expect(isReadShapedBashCommand('cat x \\\n  y')).toBe(true)
    expect(isReadShapedBashCommand('ls\n# then\npwd')).toBe(true)
  })

  it('rejects a read command whose output goes to a file', () => {
    expect(isReadShapedBashCommand("cat > src/a.ts <<'EOF'\nconst a = 1\nEOF")).toBe(false)
    expect(isReadShapedBashCommand("cat <<'EOF' > src/a.ts\nconst a = 1\nEOF")).toBe(false)
    expect(isReadShapedBashCommand('cat a.ts >> b.ts')).toBe(false)
    expect(isReadShapedBashCommand('cat a.ts > "$OUT"')).toBe(false)
    expect(isReadShapedBashCommand('git diff>fix.patch')).toBe(false)
    expect(isReadShapedBashCommand('grep -r x src &> hits.txt')).toBe(false)
    expect(isReadShapedBashCommand('cat a.ts >| b.ts')).toBe(false)
    expect(isReadShapedBashCommand('ls && cat a.ts > b.ts')).toBe(false)
  })

  it('still accepts output sent to /dev/null or another stream, and a > that is not a redirect', () => {
    expect(isReadShapedBashCommand('cat a.ts 2>/dev/null')).toBe(true)
    expect(isReadShapedBashCommand('ls &> /dev/null')).toBe(true)
    expect(isReadShapedBashCommand('grep -r x src 2>&1 | head -5')).toBe(true)
    expect(isReadShapedBashCommand('cat < a.ts')).toBe(true)
    expect(isReadShapedBashCommand("rg '=> {' src")).toBe(true)
    expect(isReadShapedBashCommand('jq ".[] | select(.n > 1)" a.json')).toBe(true)
    expect(isReadShapedBashCommand('cat <<EOF\na > b\nEOF')).toBe(true)
  })

  it('reads a quoted text with escaped quotes as one text', () => {
    expect(isReadShapedBashCommand('grep "x\\">y" file')).toBe(true)
    expect(isReadShapedBashCommand('cat > "out.txt" /dev/null')).toBe(false)
    expect(isReadShapedBashCommand('ls "C:\\src\\"; Remove-Item "C:\\src\\old.txt"')).toBe(false)
  })
})

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { LARGE_FILE_LINES, readRepository, TimeUp, type RepoAnswer } from '../src/lines-git.js'
import { judge, peopleOf } from '../src/lines-judge.js'
import { mainTips } from '../src/yield.js'

// Each test builds real repositories; slow runners need more than the default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const root = mkdtempSync(join(tmpdir(), 'codeburn-lines-test-'))
beforeAll(() => {
  process.env['HOME'] = join(root, 'home')
  process.env['GIT_CONFIG_GLOBAL'] = join(root, 'home', 'gitconfig')
  process.env['GIT_CONFIG_NOSYSTEM'] = '1'
  mkdirSync(process.env['HOME'], { recursive: true })
  // Other runs leave their folders in the usual place.
  process.env['TMPDIR'] = process.env['TEMP'] = join(root, 'tmp')
  mkdirSync(process.env['TMPDIR'])
  writeFileSync(process.env['GIT_CONFIG_GLOBAL'], '[user]\nname = T\nemail = t@example.com\n[init]\ndefaultBranch = main\n[protocol "file"]\nallow = always\n')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const numbered = (name: string, count: number, from = 1) => Array.from({ length: count }, (_, i) => `${name} ${from + i}`)
let made = 0

class Repo {
  constructor(readonly dir = join(root, `r${made++}`), init = true) {
    if (!init) return
    mkdirSync(dir, { recursive: true })
    this.git(['init', '-q'])
  }
  git(args: string[], env: Record<string, string> = {}, input?: string): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim()
  }
  write(files: Record<string, string[] | string | null>): this {
    for (const [name, lines] of Object.entries(files)) {
      const path = join(this.dir, name)
      mkdirSync(dirname(path), { recursive: true })
      if (lines === null) rmSync(path)
      else writeFileSync(path, typeof lines === 'string' ? lines : lines.map(line => `${line}\n`).join(''))
    }
    return this
  }
  commit(day: string, files: Record<string, string[] | string | null> = {}, args: string[] = []): string {
    this.write(files).git(['add', '-A'])
    const date = `${day}T12:00:00Z`
    this.git(['commit', '-q', '-m', `work of ${day}`, ...args], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
    return this.git(['rev-parse', 'HEAD'])
  }
  squash(branch: string, day: string): string {
    this.git(['switch', '-q', 'main'])
    this.git(['merge', '-q', '--squash', branch])
    return this.commit(day, {}, ['-m', `Ship ${branch}`])
  }
  merge(branch: string, day: string): string {
    this.git(['switch', '-q', 'main'])
    const date = `${day}T12:00:00Z`
    this.git(['merge', '-q', '--no-ff', '-m', `Merge ${branch}`, branch], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
    return this.git(['rev-parse', 'HEAD'])
  }
}

const NOW = Date.parse('2026-06-30T12:00:00Z')
const day = (text: string) => Date.parse(`${text}T23:59:59Z`)

/** What the check says about `shas`, made by the person or by sessions, whoever their author is. */
async function read(repo: Repo, shas: string[], ends: number[] = [NOW], deadline = Date.now() + 60_000): Promise<RepoAnswer & { of: (sha: string) => [number, ...number[]] | undefined }> {
  const git = join(repo.dir, '.git')
  const { commits, addresses } = peopleOf(git, shas, 'main')
  const { judged, others } = await judge(git, commits, { shas: new Set(shas), addresses }, Date.now() + 60_000)
  const known = [...judged].map(([sha, commit]) => ({ sha, at: commits.get(sha)!.at, ...commit }))
  const answer = await readRepository([git], mainTips(repo.dir), known.filter(c => c.state === 'main'), known.filter(c => c.state !== 'main').map(c => c.sha), others, ends, deadline)
  return { ...answer, of: sha => {
    const work = answer.works.find(w => w.sha === sha)
    return work && [work.added, ...work.present]
  } }
}

describe('lines that are still on main', () => {
  it('counts what a commit added and what later commits left of it, at the end of each month', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'old.ts': numbered('old', 5) })
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10), 'old.ts': [...numbered('old', 5), 'new'] })
    repo.commit('2026-03-10', { 'a.ts': numbered('a', 10).filter((_, i) => i !== 3 && i !== 4) })
    repo.commit('2026-04-10', { 'a.ts': numbered('a', 10).filter((_, i) => i !== 3 && i !== 4).map((line, i) => i === 0 ? 'changed' : line) })
    const ends = ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'].map(day)
    expect((await read(repo, [sha], [...ends, NOW])).of(sha)).toEqual([11, 0, 11, 9, 8, 8])
  })

  it('counts nothing for lines that somebody else wrote', async () => {
    const repo = new Repo()
    const other = repo.commit('2026-01-10', { 'a.ts': numbered('a', 10) })
    const sha = repo.commit('2026-02-10', { 'a.ts': [...numbered('a', 10), 'mine'] })
    const answer = await read(repo, [sha])
    expect(answer.of(sha)).toEqual([1, 1])
    expect(answer.of(other)).toBeUndefined()
  })

  it('follows a branch through a merge commit, its conflict included', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 6) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'a.ts': ['branch', ...numbered('a', 5, 2)], 'b.ts': numbered('b', 4) })
    repo.git(['switch', '-q', 'main'])
    const other = repo.commit('2026-02-11', { 'a.ts': ['main', ...numbered('a', 5, 2)] })
    try { repo.git(['merge', '--no-commit', '-q', 'feat']) } catch { /* the conflict */ }
    const merge = repo.commit('2026-02-12', { 'a.ts': ['branch', 'main', 'both', ...numbered('a', 5, 2)] })
    const answer = await read(repo, [sha, other, merge])
    expect(answer.of(sha)).toEqual([5, 5])
    expect(answer.of(other)).toEqual([1, 1])
    // What a merge resolves is nobody's new line.
    expect(answer.of(merge)).toEqual([0, 0])
  })

  it('finds the lines of a squashed branch, by commit, when main has not moved', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 3) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const one = repo.commit('2026-02-10', { 'b.ts': numbered('b', 10) })
    const two = repo.commit('2026-02-11', { 'b.ts': ['first', ...numbered('b', 10).slice(4)], 'a.ts': [...numbered('a', 3), 'more'] })
    const squash = repo.squash('feat', '2026-02-20')
    repo.git(['branch', '-q', '-D', 'feat'])
    repo.git(['branch', 'kept', two])
    repo.commit('2026-03-10', { 'b.ts': ['first', ...numbered('b', 10).slice(6)] })
    const ends = [day('2026-01-31'), day('2026-02-15'), day('2026-02-28'), NOW]
    const answer = await read(repo, [one, two], ends)
    // Four of the ten lines were replaced on the branch, two later on main.
    expect(answer.of(one)).toEqual([10, 0, 0, 6, 4])
    expect(answer.of(two)).toEqual([2, 0, 0, 2, 2])
    // The squash is a commit of a session as well: its lines are counted once.
    const both = await read(repo, [one, two, squash], ends)
    expect(both.of(one)).toEqual([10, 0, 0, 6, 4])
    expect(both.of(squash)).toEqual([0, 0, 0, 0, 0])
    // Only the lines of the branch commit no session made stay with the squash.
    const half = await read(repo, [one, squash], ends)
    expect(half.of(one)).toEqual([10, 0, 0, 6, 4])
    expect(half.of(squash)).toEqual([2, 0, 0, 2, 2])
  })

  it('finds the lines of a branch squashed after main moved on in the same file', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 30) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const one = repo.commit('2026-02-10', { 'a.ts': [...numbered('a', 30), ...numbered('b', 6)] })
    const two = repo.commit('2026-02-11', { 'a.ts': [...numbered('a', 30), ...numbered('b', 6).slice(0, 4), 'two', ...numbered('b', 6).slice(5)] })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-12', { 'a.ts': [...numbered('top', 7), ...numbered('a', 30)] })
    repo.squash('feat', '2026-02-20')
    repo.commit('2026-03-10', { 'a.ts': [...numbered('top', 7), ...numbered('a', 30), ...numbered('b', 6).slice(1, 4), 'two', 'b 6'] })
    const answer = await read(repo, [one, two])
    expect(answer.of(one)).toEqual([6, 4])
    expect(answer.of(two)).toEqual([1, 1])
  })

  it('finds the lines of a commit that was rebased onto a moved main', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 20) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'a.ts': [...numbered('a', 10), 'x', 'y', 'z', ...numbered('a', 10, 11)] })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-11', { 'a.ts': ['top', ...numbered('a', 20)] })
    repo.git(['cherry-pick', sha], { GIT_COMMITTER_DATE: '2026-02-12T12:00:00Z' })
    const copy = repo.git(['rev-parse', 'HEAD'])
    repo.commit('2026-03-10', { 'a.ts': ['top', ...numbered('a', 10), 'x', 'z', ...numbered('a', 10, 11)] })
    expect((await read(repo, [sha])).of(sha)).toEqual([3, 2])
    const both = await read(repo, [sha, copy])
    expect([both.of(sha), both.of(copy)]).toEqual([[3, 2], [0, 0]])
  })

  it('counts the copies of a commit that was amended before its merge once', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 3) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'b.ts': numbered('b', 8) })
    repo.git(['commit', '-q', '--amend', '-m', 'better words'], { GIT_COMMITTER_DATE: '2026-02-10T13:00:00Z' })
    const second = repo.git(['rev-parse', 'HEAD'])
    repo.squash('feat', '2026-02-20')
    const answer = await read(repo, [first, second])
    expect(answer.works.reduce((sum, work) => sum + work.added, 0)).toBe(8)
    expect(answer.works.reduce((sum, work) => sum + work.present[0]!, 0)).toBe(8)
  })

  it('counts a branch once whose commits were joined into one before its merge', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const second = repo.commit('2026-02-11', { 'b.ts': numbered('b', 6) })
    repo.git(['reset', '-q', '--soft', 'main'])
    const joined = repo.commit('2026-02-12')
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-13', { 'x.ts': ['x'] })
    repo.squash('feat', '2026-02-14')
    const answer = await read(repo, [first, second, joined])
    expect([first, second, joined].map(answer.of)).toEqual([[10, 10], [6, 6], undefined])
  })

  it('keeps the commit a session made when only its message was changed by somebody else later', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 3) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const one = repo.commit('2026-02-10', { 'b.ts': numbered('b', 8) })
    const two = repo.commit('2026-02-11', { 'c.ts': numbered('c', 5), 'b.ts': numbered('b', 6) })
    repo.git(['commit', '-q', '--amend', '-m', 'better words'], { GIT_COMMITTER_DATE: '2026-02-11T13:00:00Z' })
    repo.squash('feat', '2026-02-20')
    const answer = await read(repo, [one, two])
    expect([answer.of(one), answer.of(two)]).toEqual([[8, 6], [5, 5]])
  })

  it('sees through an empty commit made right after a squash', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 3) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const one = repo.commit('2026-02-10', { 'b.ts': numbered('b', 8) })
    repo.commit('2026-02-11', { 'c.ts': numbered('c', 2) })
    repo.squash('feat', '2026-02-20')
    repo.commit('2026-02-21', {}, ['--allow-empty'])
    expect((await read(repo, [one])).of(one)).toEqual([8, 8])
  })

  it('leaves out lines a branch took away and put back, since the squash never touched them', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 6) })
    repo.git(['switch', '-q', '-c', 'feat'])
    repo.commit('2026-02-10', { 'a.ts': numbered('a', 3), 'b.ts': ['b'] })
    const back = repo.commit('2026-02-11', { 'a.ts': [...numbered('a', 6), 'new'] })
    repo.squash('feat', '2026-02-20')
    expect((await read(repo, [back])).of(back)).toEqual([1, 1])
  })

  it('follows renamed and moved files, and counts lines moved between files as changed', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'x.ts': ['x'] })
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 20), 'lib/b.ts': numbered('b', 10), 'c.ts': numbered('c', 6) })
    repo.git(['mv', 'a.ts', 'renamed.ts'])
    repo.commit('2026-03-10', { 'renamed.ts': [...numbered('a', 19), 'edited'] })
    renameSync(join(repo.dir, 'lib'), join(repo.dir, 'packages'))
    repo.commit('2026-03-11')
    repo.commit('2026-03-12', { 'c.ts': numbered('c', 3), 'd.ts': numbered('c', 3, 4) })
    expect((await read(repo, [sha], [day('2026-02-28'), NOW])).of(sha)).toEqual([36, 36, 19 + 10 + 3])
  })

  it('finds a file that was renamed on main while a branch changed it', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('a', 20) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'a.ts': [...numbered('a', 20), 'one', 'two'] })
    repo.git(['switch', '-q', 'main'])
    repo.git(['mv', 'a.ts', 'b.ts'])
    repo.commit('2026-02-11')
    repo.merge('feat', '2026-02-12')
    expect(existsSync(join(repo.dir, 'a.ts'))).toBe(false)
    expect((await read(repo, [sha], [day('2026-02-28'), NOW])).of(sha)).toEqual([2, 2, 2])
  })

  it('takes no notice of indentation and line endings, on either side', async () => {
    const repo = new Repo()
    const before = repo.commit('2026-01-10', { 'a.ts': numbered('a', 5) })
    const indent = repo.commit('2026-02-10', { 'a.ts': numbered('a', 5).map(line => `    ${line}`) })
    const crlf = repo.commit('2026-02-11', { 'a.ts': numbered('a', 5).map(line => `\t${line}\r`) })
    const wrapped = repo.commit('2026-02-12', { 'a.ts': ['a 1', 'a', '2', ...numbered('a', 3, 3)] })
    const answer = await read(repo, [before, indent, crlf, wrapped])
    expect(answer.of(before)).toEqual([5, 4])
    expect(answer.of(indent)).toEqual([0, 0])
    expect(answer.of(crlf)).toEqual([0, 0])
    expect(answer.of(wrapped)).toEqual([2, 2])
  })

  it('leaves out lock, copied-in, generated, binary and very large files, links and submodules', async () => {
    const module = new Repo()
    module.commit('2026-01-01', { 'm.ts': ['m'] })
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': ['a'], '.gitattributes': ['api/*.ts linguist-generated', 'copied/** linguist-vendored=true', '*.bin -diff', '*.psd filter=lfs', 'plain.ts text'] })
    symlinkSync('a.ts', join(repo.dir, 'link.ts'))
    repo.git(['submodule', 'add', '-q', module.dir, 'sub'])
    const sha = repo.commit('2026-02-10', {
      'package-lock.json': numbered('lock', 50), 'web/yarn.lock': numbered('lock', 50), 'Cargo.lock': numbered('lock', 50), 'go.sum': numbered('sum', 5),
      'node_modules/x/index.js': numbered('n', 50), 'third_party/y.c': numbered('n', 50), 'dist/app.js': numbered('n', 50),
      'app.min.js': ['min'], 'x.pb.go': numbered('pb', 9), 'x_pb2.py': numbered('pb', 9), 'types.generated.ts': numbered('g', 9), 'test/__snapshots__/a.snap': numbered('s', 9),
      'api/client.ts': numbered('g', 9), 'copied/lib.ts': numbered('g', 9), 'data.bin': numbered('g', 9), 'art.psd': numbered('g', 3),
      'image.png': 'a\0b\nc\n', 'fixture.json': numbered('f', LARGE_FILE_LINES + 1),
      'plain.ts': numbered('p', 4), 'src/block.json': numbered('p', 3), 'src/clock.yaml': numbered('p', 3), 'vendor.ts': ['v'], 'lock.ts': ['l'], 'distance/a.ts': ['d'],
    })
    // The submodule's address is a line of text like any other.
    const modules = readFileSync(join(repo.dir, '.gitmodules'), 'utf-8').trim().split('\n').length
    const answer = await read(repo, [sha])
    expect(answer.of(sha)).toEqual([13 + modules, 13 + modules])
    expect(answer.works[0]!.leftOut).toBe(50 * 6 + 5 + 1 + 9 * 7 + 3 + LARGE_FILE_LINES + 1)
  })

  it('reads files with strange names', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': ['a'] })
    const names = ['with space.ts', 'quo"te.ts', 'back\\slash.ts', 'tab\there.ts', 'new\nline.ts', '-rf.ts', ':(top)x.ts', '*.ts', 'caf\u00e9.ts', 'cafe\u0301-2.ts', '\u65e5\u672c\u8a9e.ts', ' lead.ts', 'trail ', '@@ -1 +1 @@.ts', 'a\u0001b.ts']
    const sha = repo.commit('2026-02-10', Object.fromEntries(names.map(name => [name, numbered(name.replace(/\W/g, ''), 3)])))
    repo.commit('2026-03-10', Object.fromEntries(names.map(name => [name, numbered(name.replace(/\W/g, ''), 2)])))
    expect((await read(repo, [sha])).of(sha)).toEqual([names.length * 3, names.length * 2])
  })

  it('leaves a file out of both numbers when its name cannot be handed to git', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': ['a'] })
    const blob = repo.git(['hash-object', '-w', '--stdin'], {}, 'one\ntwo\n')
    const tree = execFileSync('git', ['mktree', '-z'], { cwd: repo.dir, input: Buffer.concat([Buffer.from(`100644 blob ${blob}\tbad-`), Buffer.from([0xff]), Buffer.from(`.ts\x00100644 blob ${blob}\tgood.ts\x00`)]) }).toString().trim()
    const date = { GIT_AUTHOR_DATE: '2026-02-10T12:00:00Z', GIT_COMMITTER_DATE: '2026-02-10T12:00:00Z' }
    const sha = repo.git(['commit-tree', tree, '-p', 'HEAD', '-m', 'odd'], date)
    repo.git(['update-ref', 'refs/heads/main', sha])
    const answer = await read(repo, [sha])
    expect(answer.of(sha)).toEqual([2, 2])
    expect(answer.works[0]!.leftOut).toBe(2)
  })

  it('does not take the first commit of a shallow clone for the author of every file', async () => {
    const full = new Repo()
    full.commit('2026-01-10', { 'a.ts': numbered('a', 100) })
    const cut = full.commit('2026-02-10', { 'b.ts': numbered('b', 5) })
    const sha = full.commit('2026-02-11', { 'c.ts': numbered('c', 5) })
    const dir = join(root, `r${made++}`)
    execFileSync('git', ['clone', '-q', '--depth', '2', `file://${full.dir}`, dir])
    const answer = await read(new Repo(dir, false), [cut, sha])
    expect(answer.of(sha)).toEqual([5, 5])
    expect(answer.of(cut)).toBeUndefined()
    expect(answer.unclear).toEqual([cut])
  })

  it('reads a clone that borrows the objects of another', async () => {
    const full = new Repo()
    full.commit('2026-01-10', { 'a.ts': ['a'] })
    const sha = full.commit('2026-02-10', { 'b.ts': numbered('b', 5) })
    const clone = new Repo(join(root, `r${made++}`), false)
    full.git(['clone', '-q', '--shared', full.dir, clone.dir])
    clone.commit('2026-03-10', { 'b.ts': numbered('b', 4) })
    expect((await read(clone, [sha])).of(sha)).toEqual([5, 4])
  })

  it('looks at both when the local and the remote main went separate ways', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': ['a'] })
    repo.git(['switch', '-q', '-c', 'theirs'])
    const pushed = repo.commit('2026-02-11', { 'b.ts': numbered('b', 4) })
    repo.git(['update-ref', 'refs/remotes/origin/main', pushed])
    repo.git(['switch', '-q', 'main'])
    const local = repo.commit('2026-02-10', { 'c.ts': numbered('c', 3) })
    const answer = await read(repo, [pushed, local])
    expect([answer.of(pushed), answer.of(local)]).toEqual([[4, 4], [3, 3]])
  })

  it('counts a revert as removed and says how many lines wait outside main', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': ['a'] })
    const sha = repo.commit('2026-02-10', { 'b.ts': numbered('b', 4) })
    repo.git(['revert', '--no-edit', sha], { GIT_AUTHOR_DATE: '2026-03-10T12:00:00Z', GIT_COMMITTER_DATE: '2026-03-10T12:00:00Z' })
    repo.git(['switch', '-q', '-c', 'feat'])
    const waiting = repo.commit('2026-04-10', { 'c.ts': numbered('c', 7), 'yarn.lock': numbered('l', 7) })
    const answer = await read(repo, [sha, waiting], [day('2026-02-28'), NOW])
    expect(answer.of(sha)).toEqual([4, 4, 0])
    expect(answer.loose).toMatchObject([{ sha: waiting, added: 7, present: [] }])
  })

  it('finds the lines of a squashed branch that was deleted, for each of its commits', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const second = repo.commit('2026-02-11', { 'b.ts': numbered('b', 6) })
    // The last one is nobody's session.
    repo.commit('2026-02-11', { 'c.ts': ['c'] })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-12', { 'x.ts': ['x'] })
    repo.squash('feat', '2026-02-13')
    repo.git(['branch', '-q', '-D', 'feat'])
    const answer = await read(repo, [first, second])
    expect([answer.of(first), answer.of(second)]).toEqual([[10, 10], [6, 6]])
  })

  it('finds a squash made long after the commit, and one of a branch that went on afterwards', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const second = repo.commit('2026-02-11', { 'b.ts': numbered('b', 6) })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-12', { 'x.ts': ['x'] })
    repo.squash('feat', '2026-05-13')
    repo.git(['switch', '-q', 'feat'])
    const later = repo.commit('2026-05-14', { 'c.ts': numbered('c', 3) })
    const answer = await read(repo, [first, second, later])
    expect([answer.of(first), answer.of(second)]).toEqual([[10, 10], [6, 6]])
    expect(answer.loose).toMatchObject([{ sha: later, added: 3 }])
  })

  it.each([[false], [true]])('tells the lines of two stacked and squashed branches apart (main moved before the first: %s)', async moved => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    repo.git(['switch', '-q', '-c', 'one'])
    const a = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const b = repo.commit('2026-02-10', { 'b.ts': numbered('b', 20) })
    repo.git(['switch', '-q', '-c', 'two'])
    const c = repo.commit('2026-02-11', { 'c.ts': numbered('c', 30) })
    repo.git(['switch', '-q', 'main'])
    if (moved) repo.commit('2026-02-12', { 'x.ts': ['x'] })
    repo.squash('one', '2026-02-13')
    repo.git(['switch', '-q', 'two'])
    repo.git(['merge', '-q', '--no-ff', '-m', 'Update branch', 'main'], { GIT_AUTHOR_DATE: '2026-02-14T12:00:00Z', GIT_COMMITTER_DATE: '2026-02-14T12:00:00Z' })
    repo.squash('two', '2026-02-15')
    const answer = await read(repo, [a, b, c])
    expect([a, b, c].map(answer.of)).toEqual([[10, 10], [20, 20], [30, 30]])
  })

  it('follows lines that a stacked branch took back from main when it was updated', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    repo.git(['switch', '-q', '-c', 'one'])
    const a = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const c = repo.commit('2026-02-10', { 'c.ts': numbered('c', 8) })
    repo.git(['switch', '-q', '-c', 'two'])
    const b = repo.commit('2026-02-11', { 'a.ts': [...numbered('a', 10), 'mine'], 'b.ts': numbered('b', 6) })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-12', { 'x.ts': ['x'] })
    repo.squash('one', '2026-02-13')
    repo.git(['switch', '-q', 'two'])
    expect(() => repo.git(['merge', '-q', '--no-ff', 'main'])).toThrow()
    repo.git(['checkout', '-q', '--theirs', 'a.ts'])
    repo.commit('2026-02-14')
    repo.squash('two', '2026-02-15')
    const answer = await read(repo, [a, c, b])
    expect([a, c, b].map(answer.of)).toEqual([[10, 10], [8, 8], [7, 6]])
  })

  it('counts a change once that main has from a cherry-pick and from the merge of its branch', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    repo.git(['switch', '-q', '-c', 'develop'])
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    repo.git(['switch', '-q', 'main'])
    repo.git(['cherry-pick', sha], { GIT_COMMITTER_DATE: '2026-02-15T12:00:00Z' })
    const copy = repo.git(['rev-parse', 'HEAD'])
    repo.commit('2026-02-16', { 'x.ts': ['x'] })
    repo.merge('develop', '2026-03-20')
    expect((await read(repo, [sha])).of(sha)).toEqual([10, 10])
    const both = await read(repo, [sha, copy])
    expect([both.of(sha), both.of(copy)]).toEqual([[10, 10], [0, 0]])
  })

  describe.each([['checkout'], ['squash'], ['cherry-pick']])('leaves lines that main had first to who wrote them, when a branch takes them over (%s)', how => {
    it.each([['merge'], ['squash'], ['rebase'], ['edited and merged']])('and then lands: %s', async end => {
      const repo = new Repo()
      repo.commit('2026-01-02', { 'p.ts': numbered('o', 10) })
      repo.git(['branch', 'feat'])
      const january = repo.commit('2026-01-15', { 'p.ts': [...numbered('o', 10), ...numbered('p', 20)] }, ['--author', 'Pat <pat@example.com>'])
      repo.git(['switch', '-q', 'feat'])
      const own = repo.commit('2026-04-09', { 's.ts': numbered('s', 6) })
      repo.git(how === 'checkout' ? ['checkout', 'main', '--', 'p.ts'] : how === 'squash' ? ['merge', '-q', '--squash', 'main'] : ['cherry-pick', '--no-commit', january])
      const copy = repo.commit('2026-04-10', end === 'edited and merged' ? { 'p.ts': ['one more', ...numbered('o', 10), ...numbered('p', 20)] } : {}, how === 'cherry-pick' ? ['--author', 'Pat <pat@example.com>', '--date', '2026-01-15T12:00:00Z'] : [])
      repo.git(['switch', '-q', 'main'])
      if (end === 'squash') repo.squash('feat', '2026-04-12')
      else if (end === 'rebase') {
        repo.git(['switch', '-q', 'feat'])
        repo.git(['rebase', '-q', 'main'], { GIT_COMMITTER_DATE: '2026-04-12T12:00:00Z' })
        repo.git(['switch', '-q', 'main'])
        repo.git(['merge', '-q', '--ff-only', 'feat'])
      } else repo.merge('feat', '2026-04-12')
      const sum = (answer: RepoAnswer) => answer.works.reduce(([added, present], work) => [added + work.added, present + work.present.at(-1)!], [0, 0])
      const more = end === 'edited and merged' ? 1 : 0
      expect(sum(await read(repo, [own, copy]))).toEqual([6 + more, 6 + more])
      const both = await read(repo, [january, own, copy], [day('2026-02-28'), NOW])
      expect(both.of(january)).toEqual([20, 20, 20])
      expect(both.works.filter(work => work.sha !== january).map(work => work.present[0])).not.toContain(20)
      expect(sum(both)).toEqual([26 + more, 26 + more])
    })
  })

  it('finds a squash next to lines that main had changed, of one pull request and of one on top of it', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('o', 40) })
    repo.git(['switch', '-q', '-c', 'one'])
    const a = repo.commit('2026-02-10', { 'a.ts': [...numbered('o', 10), ...numbered('a', 10), ...numbered('o', 30, 11)] })
    const b = repo.commit('2026-02-10', { 'b.ts': numbered('b', 9) })
    repo.git(['switch', '-q', '-c', 'two'])
    const c = repo.commit('2026-02-11', { 'c.ts': numbered('c', 8) })
    const d = repo.commit('2026-02-12', { 'd.ts': numbered('d', 7) })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-13', { 'a.ts': [...numbered('o', 12), 'near', ...numbered('o', 28, 13)] })
    repo.squash('one', '2026-02-14')
    repo.squash('two', '2026-02-15')
    const answer = await read(repo, [a, b, c, d])
    expect([a, b, c, d].map(answer.of)).toEqual([[10, 10], [9, 9], [8, 8], [7, 7]])
  })

  it.each<[string, (repo: Repo, first: string) => void]>([
    ['lines beside it', repo => repo.commit('2026-02-12', { 'a.ts': numbered('a', 20).map(line => line === 'a 12' ? 'changed on main' : line) })],
    ['the name of the file', repo => { repo.git(['mv', 'a.ts', 'renamed.ts']); repo.commit('2026-02-12') }],
    ['a part of the branch, by a cherry-pick', (repo, first) => repo.git(['cherry-pick', first], { GIT_COMMITTER_DATE: '2026-02-12T12:00:00Z' })],
  ])('finds a small squash after main had changed %s', async (_, move) => {
    const repo = new Repo()
    repo.commit('2026-01-01', { 'a.ts': numbered('a', 20), 'z.ts': numbered('z', 5) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const [one, two] = [
      repo.commit('2026-02-10', { 'b.ts': numbered('b', 4) }),
      repo.commit('2026-02-11', { 'a.ts': numbered('a', 20).map(line => line === 'a 10' ? 'mine 1\nmine 2' : line) }),
    ]
    repo.git(['switch', '-q', 'main'])
    move(repo, one)
    repo.squash('feat', '2026-02-13')
    // The branch goes on, and something else lands.
    repo.git(['switch', '-q', 'feat'])
    const later = repo.commit('2026-02-14', { 'later.ts': numbered('later', 3) })
    const answer = await read(repo, [one, two, later])
    expect([one, two, later].map(answer.of)).toEqual([[4, 4], [2, 2], undefined])
    expect(answer.loose.map(work => work.sha)).toEqual([later])
  })

  it('does not take a commit for shipped that lies below the part of its branch that was', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('o', 40) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const below = repo.commit('2026-02-10', { 'a.ts': ['first', ...numbered('o', 40)] })
    const picked = repo.commit('2026-02-11', { 'b.ts': numbered('b', 12) })
    const lines = ['first', ...numbered('o', 20), ...numbered('a', 12), ...numbered('o', 20, 21)]
    const above = repo.commit('2026-02-12', { 'a.ts': lines })
    const last = repo.commit('2026-02-13', { 'a.ts': [...lines, 'last'] })
    repo.git(['switch', '-q', 'main'])
    repo.git(['cherry-pick', picked], { GIT_COMMITTER_DATE: '2026-02-14T12:00:00Z' })
    repo.commit('2026-02-15', { 'a.ts': [...lines.slice(1), 'last'] })
    const answer = await read(repo, [below, picked, above, last])
    expect([below, picked, above, last].map(answer.of)).toEqual([undefined, [12, 12], [12, 12], [1, 1]])
    expect(answer.loose.map(work => [work.sha, work.added])).toEqual([[below, 1]])
  })

  it.each([
    ['a few lines', ['}', '', 'end'], { 'a.ts': 1 }], ['one line in many files', ['use strict'], Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.ts`, 1]))],
  ])('does not take %s that somebody else added elsewhere for a branch that never landed', async (_, lines, files) => {
    const repo = new Repo()
    const added = (after: number) => Object.fromEntries(Object.keys(files).map(name => [name, [...numbered('o', after), ...lines, ...numbered('o', 40 - after, after + 1)]]))
    repo.commit('2026-01-10', Object.fromEntries(Object.keys(files).map(name => [name, numbered('o', 40)])))
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', added(10))
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-03-10', added(30))
    const answer = await read(repo, [sha])
    expect(answer.works).toEqual([])
    expect(answer.loose.map(work => work.added)).toEqual([lines.length * Object.keys(files).length])
  })

  it.each([[false], [true]])('counts lines for the session that wrote them, not for the one that took them over (which landed too: %s)', async both => {
    const repo = new Repo()
    repo.commit('2026-01-02', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'one'])
    const january = repo.commit('2026-01-10', { 'a.ts': numbered('a', 10) })
    repo.git(['switch', '-q', '-c', 'two', 'main'])
    const own = [repo.commit('2026-04-08', { 'b.ts': numbered('b', 4) })]
    repo.git(['merge', '-q', '--squash', 'one'])
    const april = repo.commit('2026-04-09')
    own.push(repo.commit('2026-04-10', { 'c.ts': numbered('c', 3) }))
    repo.squash('one', '2026-04-11')
    if (both) repo.squash('two', '2026-04-12')
    const answer = await read(repo, [january, april, ...own])
    expect([january, april, ...own].map(answer.of)).toEqual([[10, 10], undefined, ...(both ? [[4, 4], [3, 3]] : [undefined, undefined])])
  })

  it('counts lines that a branch took back and put in again before its squash', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'feat'])
    const shas = [repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })]
    for (const when of ['2026-02-11', '2026-02-12']) {
      repo.git(['revert', '--no-edit', 'HEAD'], { GIT_AUTHOR_DATE: `${when}T12:00:00Z`, GIT_COMMITTER_DATE: `${when}T12:00:00Z` })
      shas.push(repo.git(['rev-parse', 'HEAD']))
    }
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-13', { 'x.ts': ['x'] })
    repo.squash('feat', '2026-02-14')
    const { works } = await read(repo, shas)
    expect(works.map(work => [work.sha, work.added, ...work.present])).toEqual([[shas[0], 10, 10]])
  })

  it.each([['merge'], ['squash']])('leaves the lines of somebody else to them when a commit is amended with their file (%s)', async end => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'feat'])
    repo.commit('2026-02-01', { 'a.ts': numbered('a', 5) })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-05', { 'p.ts': numbered('p', 20) }, ['--author', 'Pat <pat@example.com>'])
    repo.git(['switch', '-q', 'feat'])
    repo.git(['checkout', 'main', '--', 'p.ts'])
    repo.git(['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2026-02-10T12:00:00Z' })
    const sha = repo.git(['rev-parse', 'HEAD'])
    if (end === 'merge') repo.merge('feat', '2026-02-12')
    else repo.squash('feat', '2026-02-12')
    expect((await read(repo, [sha])).of(sha)).toEqual([5, 5])
  })

  it('finds a cherry-pick in a file main had renamed when its branch is merged', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('o', 30) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'a.ts': [...numbered('o', 30), ...numbered('a', 8)] })
    repo.git(['switch', '-q', 'main'])
    repo.git(['cherry-pick', sha], { GIT_COMMITTER_DATE: '2026-02-11T12:00:00Z' })
    mkdirSync(join(repo.dir, 'lib'))
    repo.git(['mv', 'a.ts', 'lib/b.ts'])
    repo.commit('2026-02-12')
    repo.merge('feat', '2026-02-13')
    expect(repo.git(['ls-files'])).toBe('lib/b.ts')
    expect((await read(repo, [sha])).of(sha)).toEqual([8, 8])
  })

  it('follows lines a branch has from main as it was updated, after a squash onto a changed file', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'a.ts': numbered('o', 40) })
    repo.git(['switch', '-q', '-c', 'one'])
    const a = repo.commit('2026-02-10', { 'a.ts': [...numbered('o', 10), ...numbered('a', 20), ...numbered('o', 30, 11)] })
    repo.git(['switch', '-q', '-c', 'two'])
    const b = repo.commit('2026-02-11', { 'b.ts': numbered('b', 6) })
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-02-12', { 'a.ts': [...numbered('o', 40), 'theirs'] })
    repo.squash('one', '2026-02-13')
    repo.git(['switch', '-q', 'two'])
    repo.git(['merge', '-q', '--no-ff', '-m', 'Update branch', 'main'], { GIT_AUTHOR_DATE: '2026-02-14T12:00:00Z', GIT_COMMITTER_DATE: '2026-02-14T12:00:00Z' })
    repo.merge('two', '2026-02-15')
    const answer = await read(repo, [a, b])
    expect([a, b].map(answer.of)).toEqual([[20, 20], [6, 6]])
  })

  it.each([['cherry-picked', 10], ['written again', 0]])('goes by who wrote a line first when a branch comes to main whose lines a session had %s there', async (how, kept) => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'theirs'])
    const theirs = repo.commit('2026-02-08', { 'a.ts': numbered('a', 10) })
    const more = repo.commit('2026-02-09', { 'c.ts': numbered('c', 3) })
    repo.git(['switch', '-q', 'main'])
    if (how === 'cherry-picked') repo.git(['cherry-pick', theirs], { GIT_COMMITTER_DATE: '2026-02-10T12:00:00Z' })
    const sha = how === 'cherry-picked' ? repo.git(['rev-parse', 'HEAD']) : repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    repo.merge('theirs', '2026-02-11')
    const answer = await read(repo, [sha, more])
    expect([sha, more].map(answer.of)).toEqual([[kept, kept], [3, 3]])
  })

  it('counts a cherry-pick once when the first branch takes it in after main had both', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    repo.git(['switch', '-q', '-c', 'other', 'main'])
    repo.commit('2026-02-10', { 'x.ts': ['x'] })
    repo.git(['cherry-pick', first], { GIT_COMMITTER_DATE: '2026-02-12T12:00:00Z' })
    const copy = repo.git(['rev-parse', 'HEAD'])
    repo.merge('feat', '2026-02-13')
    repo.merge('other', '2026-02-14')
    repo.git(['switch', '-q', 'feat'])
    repo.git(['merge', '-q', '--no-ff', '--no-edit', 'other'], { GIT_AUTHOR_DATE: '2026-02-15T12:00:00Z', GIT_COMMITTER_DATE: '2026-02-15T12:00:00Z' })
    const more = repo.commit('2026-02-16', { 'c.ts': numbered('c', 3) })
    repo.merge('feat', '2026-02-17')
    const { works } = await read(repo, [first, copy, more])
    expect([works.reduce((sum, work) => sum + work.added, 0), works.reduce((sum, work) => sum + work.present[0]!, 0)]).toEqual([13, 13])
  })

  it.each([['merge', false], ['squash and merge', false], ['squash and merge', true]] as const)('counts a commit once that was cherry-picked and amended before its branch came to main (%s, updated: %s)', async (how, updated) => {
    const repo = new Repo()
    repo.commit('2026-01-01', { 'a.ts': numbered('a', 20) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'b.ts': numbered('b', 50) })
    repo.git(['switch', '-q', 'main'])
    repo.git(['cherry-pick', first], { GIT_COMMITTER_DATE: '2026-02-11T12:00:00Z' })
    const picked = repo.git(['rev-parse', 'HEAD'])
    repo.git(['switch', '-q', 'feat'])
    repo.write({ 'b.ts': [...numbered('b', 50), 'one more'] })
    repo.git(['commit', '-q', '-a', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2026-03-12T12:00:00Z' })
    const amended = repo.git(['rev-parse', 'HEAD'])
    const theirs = ['-q', '-X', 'ours', '--no-edit']
    if (updated) repo.git(['merge', ...theirs, 'main'], { GIT_AUTHOR_DATE: '2026-03-13T12:00:00Z', GIT_COMMITTER_DATE: '2026-03-13T12:00:00Z' })
    repo.git(['switch', '-q', 'main'])
    if (how !== 'merge') {
      repo.git(['merge', '-q', '-X', 'theirs', '--squash', 'feat'])
      repo.commit('2026-04-13')
    }
    repo.git(['merge', '-q', '-X', 'theirs', '--no-ff', '--no-edit', 'feat'], { GIT_AUTHOR_DATE: '2026-05-14T12:00:00Z', GIT_COMMITTER_DATE: '2026-05-14T12:00:00Z' })
    const answer = await read(repo, [first, picked, amended], [day('2026-02-28'), NOW])
    const sum = (index: number) => answer.works.reduce((all, work) => all + [work.added, ...work.present][index]!, 0)
    expect([sum(0), sum(1), sum(2)]).toEqual([51, 50, 51])
  })

  it.each([['merge'], ['squash']] as const)('counts a file that its branch moved into a folder that does not count (%s)', async how => {
    const repo = new Repo()
    repo.commit('2026-01-01', { 'a.ts': numbered('a', 20) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'src/lib.ts': numbered('lib', 100), 'src/own.ts': numbered('own', 10) })
    repo.git(['mv', 'src/lib.ts', 'src/x.ts'])
    repo.write({ 'third_party/other.ts': numbered('not of any session', 30) })
    repo.git(['mv', 'src/x.ts', 'third_party/lib.ts'])
    repo.commit('2026-02-11')
    repo[how]('feat', '2026-02-12')
    expect((await read(repo, [sha])).of(sha)).toEqual([110, 110])
  })

  it('counts a file once that a second cherry-pick brought back beside the renamed one', async () => {
    const repo = new Repo()
    repo.commit('2026-01-01', { 'a.ts': numbered('a', 20) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'b.ts': numbered('b', 14), 'a.ts': [...numbered('a', 20), 'a 21'] })
    repo.git(['switch', '-q', 'main'])
    const pick = (day: string) => { repo.git(['cherry-pick', '--allow-empty', sha], { GIT_COMMITTER_DATE: `${day}T12:00:00Z` }); return repo.git(['rev-parse', 'HEAD']) }
    const first = pick('2026-02-11')
    repo.git(['mv', 'b.ts', 'renamed.ts'])
    repo.commit('2026-02-12')
    const second = pick('2026-02-13')
    const sums = async (shas: string[]) => {
      const { works } = await read(repo, shas)
      return [works.reduce((sum, { added }) => sum + added, 0), works.reduce((sum, { present }) => sum + present[0]!, 0)]
    }
    expect(await sums([sha, first, second])).toEqual([15, 15])
    // Whichever of the two files goes, its lines are still in the other.
    repo.git(['rm', '-q', 'renamed.ts'])
    repo.commit('2026-02-14')
    for (const shas of [[sha, first, second], [first, second]]) expect(await sums(shas)).toEqual([15, 15])
  })

  it('counts lines once that were rewritten before main got both commits a second time', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    repo.git(['switch', '-q', '-c', 'feat'])
    const first = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const second = repo.commit('2026-02-11', { 'a.ts': [...numbered('a', 2), ...numbered('b', 8)] })
    repo.git(['switch', '-q', 'main'])
    const copies = [first, second].map(sha => {
      repo.git(['cherry-pick', sha], { GIT_COMMITTER_DATE: '2026-02-12T12:00:00Z' })
      return repo.git(['rev-parse', 'HEAD'])
    })
    repo.commit('2026-02-13', { 'x.ts': ['x'] })
    repo.merge('feat', '2026-02-14')
    const { works } = await read(repo, [first, second, ...copies])
    expect(works.reduce((sum, work) => sum + work.added, 0)).toBe(18)
    expect(works.reduce((sum, work) => sum + work.present[0]!, 0)).toBe(10)
  })

  it.each([[false], [true]])('has the lines again when a revert was reverted, whatever happened in between (squashed: %s)', async squashed => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': ['o'] })
    if (squashed) repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const onMain = squashed ? repo.squash('feat', '2026-02-12') : sha
    const revert = (commit: string, when: string) => {
      repo.git(['revert', '--no-edit', commit], { GIT_AUTHOR_DATE: `${when}T12:00:00Z`, GIT_COMMITTER_DATE: `${when}T12:00:00Z` })
      return repo.git(['rev-parse', 'HEAD'])
    }
    const undone = revert(onMain, '2026-03-10')
    repo.commit('2026-04-10', { 'x.ts': ['x'] })
    const again = revert(undone, '2026-05-10')
    const ends = [day('2026-02-28'), day('2026-03-31'), NOW]
    expect((await read(repo, [sha], ends)).of(sha)).toEqual([10, 10, 0, 10])
    // The commit that brought them back wrote none of them.
    expect((await read(repo, [sha, again], ends)).of(again)?.[0]).toBe(0)
  })

  it.each([['on main'], ['in a pull request that was squashed'], ['in the squashed branch that made the change']])('gives lines back to who wrote them when a change of them was reverted %s', async where => {
    const repo = new Repo()
    const others = repo.commit('2026-01-10', { 'a.ts': numbered('o', 10) })
    const sha = repo.commit('2026-02-10', { 'a.ts': [...numbered('o', 10), ...numbered('a', 10)], 'raw name\t.ts': ['x'] })
    if (where !== 'on main') repo.git(['switch', '-q', '-c', 'feat'])
    repo.commit('2026-03-09', { 'b.ts': ['b'] })
    const change = repo.commit('2026-03-10', { 'a.ts': [...numbered('o', 6), ...numbered('new', 4), 'mine', ...numbered('a', 7, 4)] })
    const onMain = where === 'in a pull request that was squashed' ? repo.squash('feat', '2026-03-12') : change
    if (where === 'in a pull request that was squashed') repo.git(['switch', '-q', '-c', 'undo'])
    repo.git(['revert', '--no-edit', onMain], { GIT_AUTHOR_DATE: '2026-04-10T12:00:00Z', GIT_COMMITTER_DATE: '2026-04-10T12:00:00Z' })
    const revert = repo.git(['rev-parse', 'HEAD'])
    if (where !== 'on main') repo.squash(where === 'in a pull request that was squashed' ? 'undo' : 'feat', '2026-04-12')
    const answer = await read(repo, [sha, change, revert], [day('2026-03-31'), NOW])
    expect(answer.of(sha)).toEqual(where === 'in the squashed branch that made the change' ? [11, 11, 11] : [11, 8, 11])
    // It wrote nothing: neither those lines nor the ones of somebody else.
    expect(answer.of(revert) ?? [0, 0, 0]).toEqual([0, 0, 0])
    expect(answer.of(others)).toBeUndefined()
  })

  it('gives lines back that a revert brought to a file that was renamed by then', async () => {
    const repo = new Repo()
    repo.commit('2026-01-01', { 'b.ts': ['top'], 'z.ts': ['z'] })
    const sha = repo.commit('2026-02-10', { 'b.ts': ['top', ...numbered('b', 50)] })
    const removal = repo.commit('2026-02-12', { 'b.ts': ['top', ...numbered('b', 10), ...numbered('b', 10, 41)] })
    repo.git(['mv', 'b.ts', 'c.ts'])
    repo.commit('2026-02-13')
    repo.git(['revert', '--no-edit', removal])
    expect((await read(repo, [sha], [day('2026-02-13'), Date.now()])).of(sha)).toEqual([50, 20, 50])
  })

  it('gives lines back that a revert brought when main had them from a squash and a merge of their branch', async () => {
    const repo = new Repo()
    repo.commit('2026-01-01', { 'a.ts': ['top'] })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'b.ts': numbered('b', 50) })
    repo.squash('feat', '2026-02-11')
    repo.merge('feat', '2026-02-12')
    const removal = repo.commit('2026-02-13', { 'b.ts': [...numbered('b', 10), ...numbered('b', 10, 41)] })
    repo.git(['revert', '--no-edit', removal])
    expect((await read(repo, [sha], [day('2026-02-13'), Date.now()])).of(sha)).toEqual([50, 20, 50])
  })

  it('leaves a commit its lines that only says it was a revert', async () => {
    const repo = new Repo()
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    const change = repo.commit('2026-03-10', { 'a.ts': numbered('a', 7) })
    const own = repo.commit('2026-04-10', { 'a.ts': [...numbered('a', 7), ...numbered('new', 3)] }, ['-m', `This reverts commit ${change}.`])
    const answer = await read(repo, [sha, own])
    expect([sha, own].map(answer.of)).toEqual([[10, 7], [3, 3]])
  })

  it('counts only what is new when one file became two, the way git has it on main', async () => {
    const repo = new Repo()
    const before = numbered('theirs', 40)
    repo.commit('2026-01-10', { 'Button.tsx': before })
    const sha = repo.commit('2026-02-10', { 'Button.tsx': null, 'Primary.tsx': ['p 1', 'p 2', ...before.slice(2)], 'Secondary.tsx': ['s 1', 's 2', 's 3', ...before.slice(3)] })
    const written = repo.git(['blame', '-w', '--line-porcelain', 'main', '--', 'Primary.tsx']).split('\n').concat(repo.git(['blame', '-w', '--line-porcelain', 'main', '--', 'Secondary.tsx']).split('\n')).filter(line => line.startsWith(sha)).length
    expect(written).toBe(5)
    expect((await read(repo, [sha])).of(sha)).toEqual([written, written])
  })

  it('takes a file for what it is most like, though another one was made from that as well', async () => {
    const repo = new Repo()
    const [near, far] = [numbered('near', 40), [...numbered('near', 25), ...numbered('far', 15)]]
    repo.commit('2026-01-10', { 'near.ts': near, 'far.ts': far })
    const sha = repo.commit('2026-02-10', { 'near.ts': null, 'far.ts': null, 'one.ts': near, 'two.ts': [...near.slice(0, 38), 'x', 'y'] })
    expect((await read(repo, [sha])).of(sha)).toEqual([2, 2])
  })

  it('finds a file that a merge put into a folder main had renamed', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'old/a.ts': numbered('a', 9), 'old/b.ts': numbered('b', 9) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'old/new.ts': numbered('n', 10) })
    repo.git(['switch', '-q', 'main'])
    repo.git(['mv', 'old', 'lib'])
    repo.commit('2026-02-11')
    repo.git(['config', 'merge.directoryRenames', 'true'])
    repo.merge('feat', '2026-02-12')
    expect(repo.git(['ls-files'])).toContain('lib/new.ts')
    expect((await read(repo, [sha])).of(sha)).toEqual([10, 10])
  })

  it('has the lines there in the months before a revert that was itself undone', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    repo.git(['switch', '-q', '-c', 'feat'])
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    repo.squash('feat', '2026-02-11')
    for (const at of ['2026-04-10', '2026-06-10']) repo.git(['revert', '--no-edit', 'HEAD'], { GIT_AUTHOR_DATE: `${at}T12:00:00Z`, GIT_COMMITTER_DATE: `${at}T12:00:00Z` })
    expect((await read(repo, [sha], ['2026-02-28', '2026-03-31', '2026-04-30', '2026-06-30'].map(day))).of(sha)).toEqual([10, 10, 10, 0, 10])
  })

  it('takes the remote main when the local one was left behind with a commit of its own', async () => {
    const repo = new Repo()
    repo.commit('2026-01-10', { 'o.ts': numbered('o', 5) })
    const sha = repo.commit('2026-02-10', { 'a.ts': numbered('a', 10) })
    repo.git(['switch', '-q', '-c', 'theirs'])
    repo.commit('2026-03-10', { 'a.ts': numbered('a', 4) })
    repo.git(['update-ref', 'refs/remotes/origin/main', repo.commit('2026-03-11', { 'b.ts': ['b'] })])
    repo.git(['switch', '-q', 'main'])
    repo.commit('2026-06-11', { 'local.ts': ['l'] })
    expect((await read(repo, [sha])).of(sha)).toEqual([10, 4])
  })

  /** Runs `during` while every git process waits, which leaves its id in the file it is given. */
  async function withSlowGit(during: (pid: string) => Promise<void>): Promise<void> {
    const [folder, path] = [join(root, `slow${made++}`), process.env['PATH']]
    mkdirSync(folder)
    writeFileSync(join(folder, 'git'), `#!/bin/sh\necho $$ > '${join(folder, 'pid')}'\nexec sleep 60\n`, { mode: 0o755 })
    process.env['PATH'] = `${folder}:${path}`
    try { await during(join(folder, 'pid')) } finally { process.env['PATH'] = path }
  }
  const reading = (repo: Repo, sha: string, deadline: number) => readRepository([join(repo.dir, '.git')], [{ sha }], [{ sha, at: 0 }], [], new Set(), [NOW], deadline)
  const folders = () => readdirSync(tmpdir()).filter(name => name.startsWith('codeburn-lines-'))

  it.skipIf(process.platform === 'win32')('leaves neither a folder nor a git process behind when it is stopped', async () => {
    const repo = new Repo()
    const sha = repo.commit('2026-01-10', { 'a.ts': ['a'] })
    const listening = process.listenerCount('SIGTERM')
    await withSlowGit(async pid => {
      const answer = expect(reading(repo, sha, Date.now() + 60_000)).rejects.toThrow()
      await vi.waitUntil(() => existsSync(pid) && readFileSync(pid, 'utf-8').trim(), { timeout: 10_000 })
      expect(folders()).toHaveLength(1)
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
      process.emit('SIGTERM', 'SIGTERM')
      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM')
      kill.mockRestore()
      expect(folders()).toEqual([])
      const runs = () => { try { return process.kill(Number(readFileSync(pid, 'utf-8')), 0) } catch { return false } }
      await vi.waitUntil(() => !runs(), { timeout: 5_000 })
      await answer
    })
    expect(process.listenerCount('SIGTERM')).toBe(listening)
  })

  it.skipIf(process.platform === 'win32')('ends git when the time is over, and says that it was the time', async () => {
    const repo = new Repo()
    const sha = repo.commit('2026-01-10', { 'a.ts': ['a'] })
    await withSlowGit(async () => { await expect(reading(repo, sha, Date.now() + 400)).rejects.toBeInstanceOf(TimeUp) })
    expect(folders()).toEqual([])
  })

  it('gives up as a whole when the time is over', async () => {
    const repo = new Repo()
    const sha = repo.commit('2026-01-10', { 'a.ts': ['a'] })
    await expect(read(repo, [sha], [NOW], Date.now() - 1)).rejects.toBeInstanceOf(TimeUp)
  })

  it('reads and nothing else, whatever the repository is set up to run', async () => {
    const repo = new Repo()
    const trap = (name: string) => `touch ${join(root, 'trap', name)}; cat`
    mkdirSync(join(root, 'trap'))
    repo.commit('2026-01-10', { 'a.ts': ['a'], '.gitattributes': ['* diff=trap filter=trap'] })
    const sha = repo.commit('2026-02-10', { 'b.ts': numbered('b', 4) })
    const settings: Record<string, string> = {
      'diff.trap.textconv': trap('textconv'), 'diff.trap.command': trap('command'), 'diff.external': trap('external'), 'filter.trap.smudge': trap('smudge'), 'filter.trap.clean': trap('clean'),
      'core.fsmonitor': trap('fsmonitor'), 'core.pager': trap('pager'), 'core.hooksPath': join(root, 'trap'), 'core.sshCommand': trap('ssh'), 'gpg.program': trap('gpg'), 'log.showSignature': 'true',
      'blame.ignoreRevsFile': 'no-such-file', 'diff.orderFile': 'no-such-file', 'log.showRoot': 'false', 'diff.noprefix': 'true', 'diff.interHunkContext': '9', 'diff.renames': 'false', 'color.ui': 'always', 'core.quotePath': 'true', 'diff.algorithm': 'histogram',
    }
    for (const [name, value] of Object.entries(settings)) repo.git(['config', name, value])
    const state = (dir: string): string => createHash('sha1').update(readdirSync(dir, { recursive: true }).map(String).sort().map(name => {
      const stats = statSync(join(dir, name))
      return `${name} ${stats.mtimeMs} ${stats.size}`
    }).join('\n')).digest('hex')
    const before = state(repo.dir)
    const temporary = readdirSync(tmpdir()).filter(name => /^codeburn-lines-(?!test)/.test(name)).length
    const answer = await readRepository([join(repo.dir, '.git')], [{ sha }], [{ sha, at: 0 }], [], new Set(), [NOW], Date.now() + 60_000)
    expect(answer.works).toMatchObject([{ added: 4, present: [4] }])
    expect(state(repo.dir)).toBe(before)
    expect(readdirSync(join(root, 'trap'))).toEqual([])
    expect(readdirSync(tmpdir()).filter(name => /^codeburn-lines-(?!test)/.test(name)).length).toBeLessThanOrEqual(temporary)
  })
})

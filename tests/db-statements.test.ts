// Node 22.15 and 22.16 refuse a numbered place (`?1`) in a statement and end a text at its first zero byte, and 22.15 throws
// away a statement nothing holds while its rows are read. Most machines run a newer one and see none of it, so the
// statements are read here instead of run.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

/** Every text of a source file that is or may be a statement. What is put into a template stands as `$`. */
function statements(path: string, source = readFileSync(path, 'utf8')): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) found.push(node.head.text + node.templateSpans.map(({ literal }) => `$${literal.text}`).join(''))
    else if (ts.isStringLiteralLike(node)) found.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true))
  return found.filter(text => /\b(SELECT|INSERT|UPDATE|DELETE|WHERE|VALUES)\b/.test(text))
}
const files = (folder: string) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name)).map(name => join(folder, name))

const numbered = (text: string) => /\?\d/.test(text)

/** What the SELECTs of a statement give back, one text for each column. */
function returned(text: string): string[] {
  return [...text.matchAll(/\bSELECT\b/g)].flatMap(({ index }) => {
    const columns = ['']
    let depth = 0
    for (let i = index + 6; i < text.length; i++) {
      if (text[i] === '(') depth++
      if (text[i] === ')' && --depth < 0) break
      if (!depth && /^\sFROM\b/.test(text.slice(i))) break
      if (!depth && text[i] === ',') columns.push('')
      else columns[columns.length - 1] += text[i]
    }
    return columns
  })
}

/** The key of a tool ends with its name, and of a session set aside only the tool is asked for, which stands before the zero byte. The marks of the
 * whole are words. The last one asks what this Node does, and what it picks is put in as `$`. */
const whole = [/^SELECT key, value FROM state WHERE key IN \('snapshot:generation', 'snapshot:ready', 'input-fact:config'\)/, /^SELECT key, value FROM state WHERE key >= 'input-tool:'/, /^SELECT key FROM state WHERE key >= 'setaside:'/, /^SELECT char\(0\)\|\|'x' AS k$/]

/** The keys that hold a zero byte between their parts, and texts that are joined with one. As bytes they are whole. */
const cut = (text: string) => !whole.some(known => known.test(text)) && returned(text).some(column => {
  const plain = column.replace(/\b(CAST\((?:[\w.|\s]|char\(0\))+ AS BLOB\)|(count|hex|length|instr)\([^()]*\))/g, '').replace(/ AS \w+\s*$|\$ \w+\s*$/, '')
  return /char\(0\)|\bdedup_key\b/.test(plain) || /^\s*(\w+\.)?key\s*$/.test(plain) && /\bstate\b/.test(text) || /\bproject_key\b/.test(plain) && /\bsaved_day_projects\b/.test(text)
})

it('has no statement that an older Node refuses or answers in part', () => {
  const all = files('src').flatMap(path => statements(path).map(text => ({ path, text })))
  expect(all.length).toBeGreaterThan(500)
  expect(all.filter(({ text }) => numbered(text))).toEqual([])
  // The other files read the databases of other programs.
  expect(all.filter(({ path, text }) => /^src[\\/](db[\\/]|db-)/.test(path) && cut(text))).toEqual([])
})

it('reads rows one at a time only where the statement is held until the last one', () => {
  expect(files('src').filter(path => readFileSync(path, 'utf8').includes('.iterate('))).toEqual([join('src', 'db', 'rows.ts')])
})

it.each([
  ["db.prepare('SELECT 1 FROM calls WHERE id = ?1')", true, false],
  ['db.prepare(`SELECT ${a} FROM calls WHERE id = ? AND day = :day`)', false, false],
  ["db.prepare('SELECT dedup_key FROM calls')", false, true],
  ["db.prepare('SELECT id, c.dedup_key AS name FROM calls c')", false, true],
  ["db.prepare('SELECT CAST(c.dedup_key AS BLOB) AS dedup_key FROM calls c')", false, false],
  ["db.prepare('SELECT 1 FROM calls WHERE dedup_key = ?')", false, false],
  ["db.prepare('SELECT key, value FROM state')", false, true],
  ["db.prepare('SELECT value FROM state WHERE key = ?')", false, false],
  ["db.prepare('SELECT p.name || char(0) || s.native_id AS key FROM sessions s')", false, true],
  ["db.prepare('SELECT CAST(p.name || char(0) || s.native_id AS BLOB) AS key FROM sessions s')", false, false],
])('reads %s', (source, isNumbered, isCut) => {
  const [text] = statements('one.ts', source)
  expect([numbered(text!), cut(text!)]).toEqual([isNumbered, isCut])
})

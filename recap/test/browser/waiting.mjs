import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fillPage } from '../../fill.mjs'
import { checks, open } from './chrome.mjs'

const page = readFileSync(new URL('../../../dist/recap.html', import.meta.url), 'utf8')
const sample = readFileSync(new URL('../../dist/sample.html', import.meta.url), 'utf8')
const recap = JSON.parse(sample.match(/id="data">(.*?)<\/script>/s)[1])
const tools = [['claude', 'Claude'], ['codex', 'Codex'], ['grok', 'Grok Build'], ['gemini', 'Gemini'], ['cline', 'Cline'], ['dsh', 'DeepSeek Harness']]
const reading = (done, total, read) => ({ reading: { done, total, tools: tools.map(([id, name], i) => ({ id, name, isRead: i < read })) } })

/** The page as the command serves it: it opens at once and asks how far the reading is. */
export async function serve() {
  let state = { reading: { done: 0, total: 0, tools: [] } }
  const server = createServer((req, res) => res.end(req.url === '/state' ? JSON.stringify(state) : fillPage(page, null)))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/`, tell: next => { state = next }, close: () => server.close(() => {}).closeAllConnections() }
}

export async function waiting() {
  const { check, failed } = checks('waiting')
  const command = await serve()
  const { browser, page, problems } = await open(command.url)
  const says = async (selector, text) => (await page.waitForFunction(([at, words]) => document.querySelector(at).textContent === words, [selector, text], { timeout: 5000 }).catch(() => null)) !== null
  check('opens before anything is read', (await page.isVisible('#wait')) && !(await page.isVisible('main')))
  command.tell(reading(0, 0, 2))
  check('counts tools while the size is unknown', (await says('#what', 'Opening your history')) && (await says('#far', '33%')))
  command.tell(reading(23.3e9, 46.6e9, 2))
  check('says how much is read', (await says('#what', '23.3 GB of 46.6 GB read')) && (await says('#far', '50%')))
  command.tell(reading(0, 0, 2))
  await page.waitForTimeout(900)
  check('never goes back', (await page.textContent('#far')) === '50%')
  command.tell(reading(0, 0, tools.length))
  check('says when everything is read', await says('#what', 'Putting it together'))
  command.tell({ recap })
  await page.waitForSelector('main:not([hidden])', { timeout: 20000 })
  check('shows the recap without a reload', !(await page.isVisible('#wait')) && (await page.title()) === 'Your 2026 with AI')

  command.tell({ recap: null })
  await page.reload()
  check('says when there is nothing to show', await says('#wait h1', 'Nothing to look back on yet'))
  command.tell(reading(1e9, 4e9, 1))
  await page.reload()
  await says('#far', '25%')
  command.close()
  check('says when the command has ended', await says('#wait h1', 'CodeBurn has stopped'))
  check('has no errors', problems.length === 0, problems.join(' | '))
  await browser.close()
  return failed()
}

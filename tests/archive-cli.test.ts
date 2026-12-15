import { Writable } from 'node:stream'
import { writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { main, run } from '../src/archive/cli.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function capture() {
  const chunks: Buffer[] = []
  const stream = new Writable({ write(chunk, _encoding, callback) {
    chunks.push(Buffer.from(chunk))
    callback()
  } })
  return { stream, text: () => Buffer.concat(chunks).toString() }
}

it('can be imported without running and supports provider/default show and days flags', async () => {
  expect(typeof run).toBe('function')
  expect(typeof main).toBe('function')
  const secondPrompt = prompt('p2', '2026-04-10T10:00:00Z')
  const secondReply = reply('m2', 70, '2026-04-10T10:01:00Z')
  writeFileSync(file(), jsonl(prompt(), reply(), secondPrompt, secondReply))
  await expect(run('build', ['--provider', 'claude'])).resolves.toMatchObject({ complete: true })

  await expect(run('days', ['--provider', 'claude', '--from', '2026-04-10', '--to', '2026-04-10']))
    .resolves.toMatchObject({ totals: { calls: 2 } })
  await expect(run('days', ['--provider', 'claude', '--period', 'all']))
    .resolves.toMatchObject({ complete: true })

  const output = capture()
  const errors = capture()
  await expect(main(['show', '--session', 'session', '--turn', '2', '--format', 'json'], output.stream, errors.stream)).resolves.toBe(0)
  expect(JSON.parse(output.text())).toEqual([secondPrompt, secondReply])
  expect(errors.text().trim()).toBe('codeburn archive is experimental.')
})

it('reports invalid provider and missing build provider as one CLI error', async () => {
  for (const args of [
    ['build'],
    ['days', '--from', '2026-04-10', '--to', '2026-04-10'],
    ['days', '--provider', 'claude', '--period', 'all', '--from', '2026-04-10', '--to', '2026-04-10'],
    ['show', '--provider', 'other', '--session', 'session'],
    ['show', '--session', 'session', '--turn', 'oops'],
  ]) {
    const output = capture()
    const errors = capture()
    await expect(main(args, output.stream, errors.stream)).resolves.toBe(1)
    expect(output.text()).toBe('')
    expect(errors.text().trim()).toMatch(/^codeburn archive \(experimental\): /)
  }
})

it('reports only supported archive periods', async () => {
  await expect(run('days', ['--provider', 'claude', '--period', 'lifetime']))
    .rejects.toThrow('Invalid --period "lifetime". Expected today, week, 30days, month, all')
})

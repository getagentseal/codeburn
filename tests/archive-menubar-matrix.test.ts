import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { toDateString } from '../src/daily-cache.js'
import { archiveFixture, at, jsonl, reply } from './fixtures/archive.js'
import { configShape, dayShape, daysShape, menubarFixture, payloadPair, periods, shapes, turnless } from './helpers/menubar-equality.js'

const file = archiveFixture()

it('answers every menu bar and desktop status shape from the archive exactly like the session path', async () => {
  const { configs } = await menubarFixture(file)
  const day = (n: number) => toDateString(new Date(at(n, 12)))
  const matrix: [string, string[]][] = [
    ...Object.entries(shapes),
    ...configs.map((config, index) => [`config${index}`, configShape(config)] as [string, string[]]),
    ['day', dayShape(day(3))], ['days', daysShape([day(4), day(2), day(0)])],
  ]
  for (const name of ['all', 'claude', 'combined', 'desktop', 'desktopClaude', 'day']) expect(turnless(matrix.find(([shape]) => shape === name)![1]), name).toBe(true)
  const compare = async (when: string) => {
    for (const [name, argv] of matrix) {
      for (const period of periods) {
        const { expected, actual } = await payloadPair(argv, period)
        expect(actual, `${when}: ${name} ${period}`).toEqual(expected)
      }
    }
  }
  await compare('built')
  const { expected } = await payloadPair(shapes.all, 'month')
  const current = (expected as { current: { identities?: unknown[]; pullRequests?: unknown } }).current
  expect(current.identities).toHaveLength(5)
  expect(current.pullRequests).toBeTruthy()

  appendFileSync(file(), jsonl({ ...reply('today', 33, new Date().toISOString()), cwd: join(process.env.HOME!, 'work', 'app') }))
  await compare('tail today')
  expect((await buildArchive()).complete).toBe(true)
  await compare('stepped today')
}, 600_000)

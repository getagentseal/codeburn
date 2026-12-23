// The real `codeburn serve --stdio` loop around a stand-in `status` command
// that answers with the number of clean-up timers started so far. Its second
// answer leaves enough memory in use to ask for another clean-up.
import { Command } from 'commander'

import { runStdioServe } from '../../src/serve.js'

const RELEASE_SETTLE_MS = 60_000
let timers = 0
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
  if (ms === RELEASE_SETTLE_MS) timers++
  return realSetTimeout(run, ms, ...rest)
}) as typeof setTimeout

const held: number[][] = []
const buildProgram = (): Command => {
  const program = new Command()
  program.exitOverride()
  program
    .command('status')
    .option('--format <format>')
    .option('--period <period>')
    .action((opts: { period: string }) => {
      if (opts.period === 'week') for (let i = 0; i < 40; i++) held.push(new Array(1_000_000).fill(i + 0.5))
      console.log(timers)
    })
  return program
}

await runStdioServe(buildProgram)
process.exit(0)

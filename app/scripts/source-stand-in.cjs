#!/usr/bin/env node
// Stands in for a server that says where each answer came from: passes every
// call to the CLI in CODEBURN_SMOKE_CLI and adds the three fields to the frames
// of `serve`. The payload is not touched. CODEBURN_SMOKE_SOURCE is a file that
// holds what to say: none, logs or database, and the time of the data when it is not now.
const { spawn } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { createInterface } = require('node:readline')

const args = process.argv.slice(2)
const serve = args[0] === 'serve'
const cli = spawn(process.execPath, [process.env.CODEBURN_SMOKE_CLI, ...args], { stdio: [serve ? 'pipe' : 'inherit', serve ? 'pipe' : 'inherit', 'inherit'] })
cli.once('exit', (code, signal) => { process.exitCode = signal ? 1 : code })
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => cli.kill(signal))

/** What the database answers: Models, Audit, Compare and Plans. */
function takenByDatabase([command, ...rest]) {
  const format = rest[rest.indexOf('--format') + 1]
  return command === 'models' || command === 'audit' || ((command === 'compare' || command === 'status') && format === 'json')
}

if (serve) {
  const asked = new Map()
  createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line)
    if (request.args) asked.set(request.id, request.args)
    cli.stdin.write(line + '\n')
  }).on('close', () => cli.stdin.end())
  createInterface({ input: cli.stdout }).on('line', line => {
    const frame = JSON.parse(line)
    const [say, time] = readFileSync(process.env.CODEBURN_SMOKE_SOURCE, 'utf8').split(' ')
    if (frame.ok === true && say !== 'none' && asked.has(frame.id)) {
      const asOf = time ?? new Date().toISOString()
      Object.assign(frame, !takenByDatabase(asked.get(frame.id)) ? { source: 'logs', asOf }
        : say === 'database' ? { source: 'database', asOf } : { source: 'logs', reason: 'filling', asOf })
      asked.delete(frame.id)
    }
    process.stdout.write(JSON.stringify(frame) + '\n')
  })
}

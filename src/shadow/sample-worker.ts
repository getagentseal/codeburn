import { execFile } from 'node:child_process'
import { constants, setPriority } from 'node:os'
import { parentPort, workerData } from 'node:worker_threads'
import { comparePayload } from './payload.js'

// The one-shot inherits serve hydration but has no capture, so it cannot recurse.
const { cli, args, output, version } = workerData
const loader = cli.endsWith('.ts') ? ['--import', 'tsx'] : []
const child = execFile(process.execPath, [...loader, cli, ...args], {
  timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
}, (error, stdout) => {
  if (error) throw error
  parentPort!.postMessage(comparePayload(output, stdout, version))
})
parentPort!.once('message', () => child.kill())
parentPort!.unref()
if (child.pid) {
  try { setPriority(child.pid, constants.priority.PRIORITY_LOW) } catch { /* unsupported */ }
}

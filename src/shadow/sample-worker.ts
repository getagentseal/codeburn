import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { constants, setPriority } from 'node:os'
import { parentPort, workerData } from 'node:worker_threads'
import { defaultAdapter } from '../archive/adapter.js'
import { sourceFingerprint } from './memo.js'
import { comparePayload } from './payload.js'

const { cli, args, output, version, fingerprint } = workerData

async function moved() {
  const inputs = sourceFingerprint()
  for (const path of await defaultAdapter.discover()) {
    const info = statSync(path, { throwIfNoEntry: false })
    if (!info) return true
    inputs.add(path, info)
  }
  return inputs.digest() !== fingerprint
}

// The one-shot inherits serve hydration but has no capture, so it cannot recurse.
if (await moved()) parentPort!.postMessage('skippedMoved')
else {
  const loader = cli.endsWith('.ts') ? ['--import', 'tsx'] : []
  const child = execFile(process.execPath, [...loader, cli, ...args], {
    env: { ...process.env, CODEBURN_SAMPLE_LIVE_AT: JSON.parse(output).generated },
    timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  }, async (error, stdout) => {
    if (await moved()) return parentPort!.postMessage('skippedMoved')
    if (error) throw error
    parentPort!.postMessage(comparePayload(output, stdout, version))
  })
  parentPort!.once('message', () => child.kill())
  parentPort!.unref()
  if (child.pid) {
    try { setPriority(child.pid, constants.priority.PRIORITY_LOW) } catch { /* unsupported */ }
  }
}

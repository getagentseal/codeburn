import { parentPort, workerData } from 'node:worker_threads'

import { restorePricingState, type PricingSnapshot } from './models.js'
import { readSnapshot, snapshotToJson, type FileContext } from './store-read.js'

const port = parentPort
if (!port) throw new Error('store-worker must be started as a worker thread')
restorePricingState((workerData as { pricing: PricingSnapshot }).pricing)

port.on('message', (msg: { path: string; fileId: number; ctx: FileContext }) => {
  readSnapshot(msg.path, msg.fileId, msg.ctx).then(
    snap => port.postMessage({ json: snapshotToJson(snap) }),
    (err: unknown) => port.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  )
})

import { serialize } from 'node:v8'
import { parentPort, workerData } from 'node:worker_threads'
import { restorePricingState, snapshotPricingState } from '../models.js'
import { getJsonlAdapter } from './adapter.js'
import { RESULT_BYTES, type Window } from './plan.js'
import { readFrame } from './read.js'

const port = parentPort!
restorePricingState({ ...snapshotPricingState(), ...workerData })
const adapter = getJsonlAdapter(String(workerData.provider))
port.on('message', (batch: Window[]) => {
  const data = serialize(batch.map(window => readFrame(window, true, adapter)))
  if (data.buffer.byteLength > RESULT_BYTES) port.postMessage({ kind: 'too-large' })
  else port.postMessage({ data }, [data.buffer])
})

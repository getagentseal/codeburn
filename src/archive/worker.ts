import { serialize } from 'node:v8'
import { parentPort, workerData } from 'node:worker_threads'
import { restorePricingState, snapshotPricingState } from '../models.js'
import { getJsonlAdapter } from './adapter.js'
import { RESULT_BYTES, type Window } from './plan.js'
import { readFrame } from './read.js'
import { addTiming, timeSync } from './timings.js'
import { traceStart } from './trace.js'
import { FrameReader } from './frame-file.js'
import { statusInputs } from './status-derive.js'
import type { StatusAnswer, StatusMessage } from './status-pool.js'

const port = parentPort!
traceStart('worker')
restorePricingState({ ...snapshotPricingState(), ...workerData })
const adapter = getJsonlAdapter(String(workerData.provider))
let frames: { key: string; reader: FrameReader } | undefined

function status(message: StatusMessage): StatusAnswer {
  const { id, path, generation, previous, start, offset } = message
  try {
    const key = `${generation}:${path}`
    if (frames?.key !== key) {
      frames?.reader.close()
      frames = { key, reader: new FrameReader(path, generation) }
    }
    const { reader } = frames
    const inputs = timeSync('worker.statusInputs', () => statusInputs(previous, message.frames, start, offset, frame => reader.lines(frame)))
    return { kind: 'status', id, inputs: inputs ? inputs.data() : null }
  } catch (error) {
    return { kind: 'status', id, error: error instanceof Error ? error.message : String(error) }
  }
}

port.on('message', (batch: Window[] | StatusMessage) => {
  if (!Array.isArray(batch)) {
    port.postMessage(status(batch))
    return
  }
  const results = batch.map(window => readFrame(window, true, adapter))
  const data = timeSync('worker.serialize', () => serialize(results))
  if (data.buffer.byteLength > RESULT_BYTES) port.postMessage({ kind: 'too-large' })
  else port.postMessage({ data }, [data.buffer])
})

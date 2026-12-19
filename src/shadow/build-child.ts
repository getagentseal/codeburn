import { join } from 'node:path'
import { warmFile } from '../archive/warm.js'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { traceStart } from '../archive/trace.js'

traceStart('build-child')

// After a reboot the archive is out of the OS cache and a step would wait on scattered page reads. The pass over
// it starts before the step's own modules load, so the two overlap; the step waits for it once it has planned.
const stop = new AbortController()
const warmed = warmFile(join(getCodeburnCacheDir(), 'archive', 'archive.sqlite'), { onlyIfCold: true, signal: stop.signal })
const { runStep } = await import('./build-step.js')
runStep(warmed, stop)

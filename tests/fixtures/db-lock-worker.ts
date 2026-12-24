import { acquireWorkerLock } from '../../src/db/worker-lock.js'

const lock = acquireWorkerLock(process.argv[2]!)
if (lock) {
  // Remain alive until the test simulates an abrupt exit.
  process.on('disconnect', () => lock.release())
}
process.send!(Boolean(lock))

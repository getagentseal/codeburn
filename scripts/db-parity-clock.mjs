// Preloaded by the parity scripts in throwaway CLI processes. Give
// "today" real fixture data and keep the full generated timestamps comparable.
import { mock } from 'node:test'
mock.timers.enable({ apis: ['Date'], now: Date.parse(process.env.CODEBURN_PARITY_CLOCK ?? '2026-09-22T13:00:00Z') })
globalThis.fetch = async () => {
  throw new Error('Offline CLI parity run')
}

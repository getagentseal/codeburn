// Preloaded into a CLI child (`--import`) to pin its wall clock at
// CODEBURN_TEST_NOW_MS, so two runs at the same instant are comparable byte
// for byte. Timers and performance.now() keep real time.
const fixed = Number(process.env['CODEBURN_TEST_NOW_MS'])

if (Number.isFinite(fixed)) {
  const RealDate = Date
  class FrozenDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fixed)
      else super(...(args as [string | number | Date]))
    }

    static override now(): number {
      return fixed
    }
  }
  globalThis.Date = FrozenDate as DateConstructor
}

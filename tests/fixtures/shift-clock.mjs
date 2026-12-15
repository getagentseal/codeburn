const shift = Number(process.env.STORE_TEST_SHIFT_DAYS ?? 0) * 86_400_000
if (shift) {
  const RealDate = Date
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + shift)
      else super(...args)
    }
    static now() { return RealDate.now() + shift }
  }
}

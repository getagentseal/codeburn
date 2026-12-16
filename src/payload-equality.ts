/// Whether two payload numbers agree: within a relative 1e-9 (absolute 1e-9
/// near zero), so float summation order is not a difference. Integers are
/// counts and must match exactly.
export function sameNumber(a: number, b: number): boolean {
  if (a === b) return true
  if (Number.isInteger(a) && Number.isInteger(b)) return false
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
}

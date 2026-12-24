// Compare serialized CLI payloads, including absent keys and array order.
// The numeric split is diagnostic only. Even a rounding difference fails.
export type Differences = {
  checked: number
  different: number
  rounding: number
  examples: string[]
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function comparePayload(expected: unknown, actual: unknown): Differences {
  const roundingExamples: string[] = []
  const result: Differences = { checked: 0, different: 0, rounding: 0, examples: [] }
  function mismatch(path: string, reason: string): void {
    result.different++
    // No field values in logs. Keys may also be project paths, so mask dynamic names.
    if (result.examples.length < 5) result.examples.push(`${reason} ${path}`)
  }
  function walk(a: unknown, b: unknown, path: string): void {
    if (Array.isArray(a) && Array.isArray(b)) {
      result.checked++
      if (a.length !== b.length) mismatch(path, 'length')
      for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`)
    } else if (isRecord(a) && isRecord(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const child = path + '.' + (/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key) ? key : '<key>')
        if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) {
          result.checked++
          mismatch(child, Object.hasOwn(a, key) ? 'missing' : 'extra')
        } else walk(a[key], b[key], child)
      }
    } else {
      result.checked++
      if (a === b) return
      if (
        typeof a === 'number' &&
        typeof b === 'number' &&
        !(Number.isInteger(a) && Number.isInteger(b)) &&
        Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a))
      ) {
        result.rounding++
        if (roundingExamples.length < 5) roundingExamples.push('numeric ' + path)
      } else mismatch(path, 'value')
    }
  }
  walk(expected, actual, '$')
  if (!result.different) result.examples = roundingExamples
  return result
}

// The DB overview owns all of current and history, including labels, savings,
// provider order and the full timeline. Device state and live probes are separate.
export function overviewFields(value: unknown) {
  if (
    !isRecord(value) ||
    !isRecord(value.current) ||
    !isRecord(value.history) ||
    !Array.isArray(value.history.daily) ||
    !isRecord(value.history.timeline) ||
    !Array.isArray(value.history.timeline.points)
  )
    throw new Error('incomplete overview')
  return { current: value.current, history: value.history }
}

// The frozen CLI capture stores five arguments using printf %q. This is data,
// never a shell program. New captures can use plain unescaped string values.
export function readSelection(text: string): Map<string, string> {
  const selection = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    const match = /^(CMP_A|CMP_B|PFILTER|PKEY|MKEY)=(.*)$/.exec(line)
    if (!match || selection.has(match[1])) throw new Error('invalid reference arguments')
    selection.set(match[1], match[2] === "''" ? '' : match[2].replace(/\\(.)/g, '$1'))
  }
  return selection
}

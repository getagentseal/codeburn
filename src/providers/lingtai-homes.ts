import { dirname, join, resolve } from 'path'

export function cwdLingTaiHomes(cwd: string): string[] {
  const homes: string[] = []
  let current = resolve(cwd)
  for (;;) {
    homes.push(join(current, '.lingtai'))
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return homes
}

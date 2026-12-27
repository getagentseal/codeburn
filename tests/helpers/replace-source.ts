import { cp, rename, rm, stat } from 'node:fs/promises'

/**
 * Puts a new file in the place of `path`. The new one exists beside the old one before it takes its
 * name, so the cache sees a replacement even where a freed inode goes straight to the next file.
 * Windows file numbers can be longer than a double holds, and two neighbours then look the same:
 * a copy moves on until the number differs.
 */
export async function replaceSource(path: string, write: (next: string) => Promise<unknown>): Promise<void> {
  const old = await stat(path).catch(() => null)
  const spares: string[] = []
  let next = `${path}.next`
  await write(next)
  while ((await stat(next)).ino === old?.ino) {
    const copy = `${next}.next`
    await cp(next, copy, { preserveTimestamps: true })
    spares.push(next)
    next = copy
  }
  await rename(next, path)
  for (const spare of spares) await rm(spare)
}

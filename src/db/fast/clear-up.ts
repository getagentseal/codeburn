/** An Overview of all time leaves a hundred megabytes behind, and V8 would let several of them come together. To pick them up takes some 15 ms.
 * A heap above the upper limit holds the sessions of the old way. Going over that takes long, and other hands look after it. */
export async function clearUp(): Promise<void> {
  const used = process.memoryUsage().heapUsed / 1024 / 1024
  if (used > 100 && used < 400) await (await import('../../serve.js')).collectGarbage(true)
}

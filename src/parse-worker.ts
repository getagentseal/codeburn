import { parentPort, workerData, type MessagePort } from 'worker_threads'
import { routeCodexParentReplay } from './codex-fork-replay.js'
import { restorePricingState, type PricingSnapshot } from './models.js'
import { onBytesRead } from './fs-utils.js'
import type { ParentQuestion, ParentReply, ParentRequest, ParseJob, WorkerMessage } from './parse-workers.js'
import { parseClaudeFileFull, routeSubagentCalls, takeSessionNotes } from './parser.js'
import { parseCodexFileFull } from './providers/codex.js'

const port = parentPort
if (!port) throw new Error('parse-worker must be started as a worker thread')

const { pricing, parentAnswers } = workerData as { pricing: PricingSnapshot; parentAnswers: MessagePort }
restorePricingState(pricing)

const replies = new Map<number, { resolve: (answer: unknown) => void; reject: (err: Error) => void }>()
let nextRequest = 0
parentAnswers.on('message', (msg: ParentReply) => {
  const reply = replies.get(msg.id)
  replies.delete(msg.id)
  if (msg.error !== undefined) reply?.reject(new Error(msg.error))
  else reply?.resolve(msg.answer ?? null)
})
const askParent = <T>(question: ParentQuestion): Promise<T> => new Promise((resolve, reject) => {
  const id = nextRequest++
  replies.set(id, { resolve: resolve as (answer: unknown) => void, reject })
  parentAnswers.postMessage({ id, question } satisfies ParentRequest)
})
routeCodexParentReplay((...args) => askParent({ about: 'codex-replay', args }))
routeSubagentCalls(filePaths => askParent({ about: 'subagent-calls', filePaths }))

// The largest sessions take many seconds each, and a progress bar should not stand still for so long.
const TELL_EVERY_BYTES = 32 * 1024 * 1024
let untold = 0
onBytesRead(bytes => {
  untold += bytes
  if (untold < TELL_EVERY_BYTES) return
  port.postMessage({ read: untold } satisfies WorkerMessage)
  untold = 0
})

// The parsed turns go back as a JSON string rather than as a live object graph:
// structured-cloning a whole corpus of turns costs more than the parallel parse
// saves, while a string is a single copy the parent re-parses at memcpy speed.
// `msgIds` / `keys` is every dedup key this file claimed; the parent uses it to
// prove no earlier file already owned one before installing the result. A Codex
// job also carries back the cache entry it would have written, because the cache
// module's per-directory state belongs to the parent, not to a thread.
port.on('message', (msg: ParseJob) => {
  void (async () => {
    untold = 0
    try {
      const seen = new Set<string>()
      if (msg.kind === 'codex') {
        const parsed = await parseCodexFileFull(msg.source, seen)
        port.postMessage({ json: JSON.stringify({ ...parsed, keys: [...seen], path: msg.source.path }) })
        return
      }
      if (msg.noted) takeSessionNotes((await import('./session-notes.js')).sessionNotes)
      const parsed = await parseClaudeFileFull(msg.filePath, seen, msg.noted)
      port.postMessage({ json: parsed === null ? null : JSON.stringify({ ...parsed, msgIds: [...seen], path: msg.filePath }) })
    } catch (err) {
      port.postMessage({ error: err instanceof Error ? err.message : String(err) })
    }
  })()
})

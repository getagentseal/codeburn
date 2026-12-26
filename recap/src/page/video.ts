import type { Film } from '../types.js'
import { canSaveVideo, videoFile, type Progress } from './save.js'

interface Job {
  /** Names everything the video shows and plays. */
  key: string
  stop: AbortController
  listeners: Set<Progress>
  /** The person asked for the file, so it is finished even when they choose another style. */
  saved: boolean
  done: boolean
  file: Promise<Blob>
}
interface Source {
  key: () => string
  film: () => Film
  audio: () => Promise<AudioBuffer> | null
}

/** Makes one video at a time and keeps it until the film changes. */
export function createVideoMaker({ key, film, audio }: Source) {
  let job: Job | null = null
  let saving: Promise<unknown> = Promise.resolve()

  async function make(signal: AbortSignal, onProgress: Progress) {
    const [wish, music] = [film(), audio()]
    await saving
    signal.throwIfAborted()
    if (!(await canSaveVideo(wish.format))) throw new Error('This browser cannot save videos. The picture works, or open the page in Chrome.')
    const piece = await music
    signal.throwIfAborted()
    return videoFile(wish, piece, signal, onProgress)
  }
  function begin() {
    const stop = new AbortController()
    const listeners = new Set<Progress>()
    const mine: Job = {
      key: key(),
      stop,
      listeners,
      saved: false,
      done: false,
      file: make(stop.signal, share => listeners.forEach(listener => listener(share))),
    }
    mine.file.then(
      () => {
        mine.done = true
        listeners.clear()
      },
      () => {
        if (job === mine) job = null
      },
    )
    return mine
  }

  function get(onProgress: Progress, save = false) {
    job ??= begin()
    job.listeners.add(onProgress)
    job.saved ||= save
    if (save) saving = job.file.catch(() => {})
    return job.file
  }
  /** Stops a video that nobody waits for anymore. */
  function drop() {
    if (!job || job.saved || job.done) return
    job.stop.abort()
    job = null
  }
  function filmChanged() {
    if (!job || job.key === key()) return
    drop()
    job = null
  }
  return { get, drop, filmChanged }
}

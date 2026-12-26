import type { Recap, Timetable, TuneName } from '../types.js'
import { RATE } from '../sound/synth.js'
import type { Order, Piece } from '../sound/worker.js'

/** The bundled code of sound/worker.ts, put in by the build. */
declare const __WORKER__: string

interface Wish {
  order: Order
  resolve: (piece: AudioBuffer) => void
  reject: (problem: Error) => void
}
// by tune and length
const waiting = new Map<string, Wish>() // the newest wish last
const pieces = new Map<string, Promise<AudioBuffer>>()
let worker: Worker | null = null
let busy: string | null = null // what the worker plays now

function toAudioBuffer({ left, right }: Piece) {
  const audio = new AudioBuffer({ length: left.length, numberOfChannels: 2, sampleRate: RATE })
  audio.copyToChannel(left, 0)
  audio.copyToChannel(right, 1)
  return audio
}

function start() {
  const player = new Worker(URL.createObjectURL(new Blob([__WORKER__], { type: 'text/javascript' })))
  player.onmessage = ({ data }: MessageEvent<Piece>) => {
    waiting.get(busy!)?.resolve(toAudioBuffer(data))
    waiting.delete(busy!)
    busy = null
    next()
  }
  player.onerror = () => {
    for (const { reject } of waiting.values()) reject(new Error('The music could not be made.'))
    waiting.clear()
    pieces.clear()
    player.terminate()
    worker = null
    busy = null
  }
  return player
}
/** One piece at a time, the newest wish first: whoever tries all tunes quickly waits only for the last one. */
function next() {
  const newest = [...waiting].pop()
  if (busy || !newest) return
  worker ??= start()
  busy = newest[0]
  worker.postMessage(newest[1].order)
}

/** Makes a tune once for each length and keeps it. */
export function music(facts: Recap, times: Timetable, tune: TuneName) {
  const key = `${tune} ${times.total}`
  const asked = waiting.get(key)
  if (asked) {
    waiting.delete(key)
    waiting.set(key, asked) // wished again: now it is the newest
  }
  let piece = pieces.get(key)
  if (!piece) {
    const { all, helpers, tools, word, mergeDays } = facts
    piece = new Promise<AudioBuffer>((resolve, reject) => {
      waiting.set(key, { resolve, reject, order: { tune, times, facts: { all, helpers, tools, word, mergeDays } } })
      next()
    })
    piece.catch(() => {}) // whoever plays or saves the piece reports the problem
    pieces.set(key, piece)
  }
  return piece
}

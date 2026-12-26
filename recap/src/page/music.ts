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
const waiting = new Map<TuneName, Wish>() // the newest wish last
const pieces = new Map<TuneName, Promise<AudioBuffer>>()
let worker: Worker | null = null
let busy = false

function toAudioBuffer({ left, right }: Piece) {
  const audio = new AudioBuffer({ length: left.length, numberOfChannels: 2, sampleRate: RATE })
  audio.copyToChannel(left, 0)
  audio.copyToChannel(right, 1)
  return audio
}

function start() {
  const player = new Worker(URL.createObjectURL(new Blob([__WORKER__], { type: 'text/javascript' })))
  player.onmessage = ({ data }: MessageEvent<Piece>) => {
    waiting.get(data.tune)?.resolve(toAudioBuffer(data))
    waiting.delete(data.tune)
    busy = false
    next()
  }
  player.onerror = () => {
    for (const { reject } of waiting.values()) reject(new Error('The music could not be made.'))
    waiting.clear()
    pieces.clear()
    player.terminate()
    worker = null
    busy = false
  }
  return player
}
/** One piece at a time, the newest wish first: whoever tries all tunes quickly waits only for the last one. */
function next() {
  const wish = [...waiting.values()].pop()
  if (busy || !wish) return
  worker ??= start()
  busy = true
  worker.postMessage(wish.order)
}

/** Makes a tune once and keeps it. Its length depends only on the facts and its own tempo. */
export function music(facts: Recap, times: Timetable, tune: TuneName) {
  const asked = waiting.get(tune)
  if (asked) {
    waiting.delete(tune)
    waiting.set(tune, asked) // wished again: now it is the newest
  }
  let piece = pieces.get(tune)
  if (!piece) {
    const { all, helpers, tools, word, mergeDays } = facts
    piece = new Promise<AudioBuffer>((resolve, reject) => {
      waiting.set(tune, { resolve, reject, order: { tune, times, facts: { all, helpers, tools, word, mergeDays } } })
      next()
    })
    piece.catch(() => {}) // whoever plays or saves the piece reports the problem
    pieces.set(tune, piece)
  }
  return piece
}

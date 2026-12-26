import type { SoundFacts, Timetable, TuneName } from '../types.js'
import { sound } from './sound.js'

export interface Order {
  facts: SoundFacts
  times: Timetable
  tune: TuneName
}
export interface Piece {
  tune: TuneName
  left: Float32Array<ArrayBuffer>
  right: Float32Array<ArrayBuffer>
}

self.onmessage = ({ data: { facts, times, tune } }: MessageEvent<Order>) => {
  const [left, right] = sound(facts, times, tune)
  const piece: Piece = { tune, left, right }
  self.postMessage(piece, { transfer: [left.buffer, right.buffer] })
}

import type { Timetable, TuneName } from '../types.js'
import { score } from '../sound/score.js'
import { RATE, TUNES } from '../sound/tunes.js'

/** The files of `music/` as addresses, put in by the build. A build without the files has no music. */
declare const __TRACKS__: Partial<Record<TuneName, string>>

export const tunes = (Object.keys(TUNES) as TuneName[]).filter(tune => __TRACKS__[tune])

/** Long enough to hide a cut, too short to hear. */
const FADE = 0.004
/** How loud the muffled part is, so that the drop after it feels loud. */
const QUIET = 0.45
const tracks = new Map<TuneName, Promise<AudioBuffer>>()
const pieces = new Map<string, Promise<AudioBuffer>>()

async function load(tune: TuneName) {
  const file = await fetch(__TRACKS__[tune]!)
  return new OfflineAudioContext(2, 1, RATE).decodeAudioData(await file.arrayBuffer())
}

async function cut(times: Timetable, tune: TuneName) {
  if (!tracks.has(tune)) tracks.set(tune, load(tune))
  const track = await tracks.get(tune)!
  const { bpm } = TUNES[tune]
  const bar = 240 / bpm
  const context = new OfflineAudioContext(2, Math.ceil(times.total * RATE), RATE)
  for (const { at, from, length, muffled } of score(times, bpm)) {
    const [start, end] = [at * bar, (at + length) * bar]
    const level = muffled ? QUIET : 1
    const source = context.createBufferSource()
    const gain = context.createGain()
    source.buffer = track
    if (muffled) source.connect(new BiquadFilterNode(context, { type: 'lowpass', frequency: 380 })).connect(gain)
    else source.connect(gain)
    gain.connect(context.destination)
    gain.gain.setValueAtTime(at ? 0 : level, start)
    gain.gain.linearRampToValueAtTime(level, start + FADE)
    gain.gain.setValueAtTime(level, end)
    gain.gain.linearRampToValueAtTime(0, end + FADE)
    source.start(start, from * bar, length * bar + FADE)
  }
  return context.startRendering()
}

/** Cuts a track once for each length of the film and keeps it. */
export function music(times: Timetable, tune: TuneName) {
  const key = `${tune} ${times.parts} ${times.total}`
  if (!pieces.has(key)) {
    const piece = cut(times, tune)
    piece.catch(() => pieces.delete(key)) // whoever plays or saves the piece reports the problem
    pieces.set(key, piece)
  }
  return pieces.get(key)!
}

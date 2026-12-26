import type { Film } from '../types.js'
import { draw } from '../film/index.js'
import { startOf } from '../film/timetable.js'
import { RATE } from '../sound/tunes.js'

interface Options {
  canvas: HTMLCanvasElement
  progress: HTMLElement
  clock: HTMLElement
  film: () => Film
  audio: () => Promise<AudioBuffer> | null
  onChange: (playing: boolean) => void
  onProblem: (problem: unknown) => void
}

const time = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

export function createPlayer({ canvas, progress, clock, film, audio, onChange, onProblem }: Options) {
  let second = 0
  let playing = false
  let startedAt = 0
  let heard: (() => number) | null = null // the second the person hears now
  let context: AudioContext | undefined
  let node: AudioBufferSourceNode | null = null
  let turn = 0 // everything that belongs to an older turn stops

  const paint = () => {
    const now = film()
    const width = Math.round(canvas.clientWidth * devicePixelRatio)
    draw(canvas, now, second, Math.max(1, Math.min(now.format.videoWidth, width)))
    progress.style.width = (100 * second) / now.times.total + '%'
    clock.textContent = `${time(second)} / ${time(now.times.total)}`
  }
  const atEnd = () => second > film().times.total - 0.1

  function stop() {
    turn++
    playing = false
    node?.stop()
    node = heard = null
    onChange(false)
  }
  async function play() {
    stop()
    const mine = turn
    if (atEnd()) second = 0
    playing = true
    onChange(true)
    paint() // the music may need a moment
    const music = audio()
    if (music) {
      try {
        await startMusic(music, second, mine)
      } catch (problem) {
        if (mine === turn) onProblem(problem)
      }
      if (mine !== turn) return
    }
    startedAt = performance.now() / 1000 - (heard ? heard() : second)
    requestAnimationFrame(() => tick(mine))
  }
  async function startMusic(music: Promise<AudioBuffer>, from: number, mine: number) {
    if ('audioSession' in navigator) Object.assign(navigator.audioSession as object, { type: 'playback' }) // an iPhone on silent still plays
    context ??= new AudioContext({ sampleRate: RATE })
    const sound = context
    // asked for before the first await: a browser only starts the sound while it handles the click
    const awake = Promise.race([sound.resume().catch(() => {}), new Promise(resolve => setTimeout(resolve, 2000))])
    const piece = await music
    await awake
    if (mine !== turn) return
    if (sound.state !== 'running') throw new Error('The sound of this device did not start, so the film plays without music.')
    const when = sound.currentTime + 0.05
    node = sound.createBufferSource()
    node.buffer = piece
    node.connect(sound.destination)
    node.start(when, from)
    heard = () => from + sound.currentTime - when - (sound.outputLatency || 0)
  }
  // The clock of the sound moves in steps, so the picture follows its own clock and only corrects larger gaps.
  function secondNow() {
    if (heard && context?.state !== 'running') return second
    const seen = performance.now() / 1000 - startedAt
    if (!heard || Math.abs(heard() - seen) < 0.06) return seen
    startedAt += seen - heard()
    return heard()
  }
  function tick(mine: number) {
    if (mine !== turn) return
    const { total } = film().times
    second = Math.max(second, secondNow())
    if (second >= total) {
      second = total
      stop()
    } else requestAnimationFrame(() => tick(mine))
    paint()
  }
  /** Goes to a moment and plays on if the film was playing. */
  function seek(to: number) {
    const was = playing
    stop()
    second = Math.min(Math.max(0, to), film().times.total)
    paint()
    if (was && !atEnd()) play()
  }
  function showCard() {
    stop()
    second = film().times.total
    paint()
  }
  /** To the start of the next or the previous scene. */
  function step(forward: boolean) {
    const { times } = film()
    const starts = times.parts.map(part => startOf(times, part))
    if (forward) seek(starts.find(start => start > second + 0.05) ?? times.total)
    else seek(starts.findLast(start => start < second - 0.6) ?? 0)
  }

  new ResizeObserver(() => playing || paint()).observe(canvas)
  return {
    play,
    stop,
    seek,
    step,
    showCard,
    toggle: () => (playing ? stop() : play()),
    isPlaying: () => playing,
    place: () => second / film().times.total,
  }
}

import { AudioBufferSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, canEncodeAudio, canEncodeVideo } from 'mediabunny'
import type { Film, Format } from '../types.js'
import { heightOf } from '../film/formats.js'
import { draw } from '../film/index.js'
import { RATE } from '../sound/tunes.js'

const FPS = 60
const VIDEO = { codec: 'avc', bitrate: 10e6 } as const
const AUDIO = { numberOfChannels: 2, sampleRate: RATE, bitrate: 192e3 }

export type Progress = (share: number) => void

export const canSaveVideo = (format: Format) => {
  const width = format.videoWidth
  return canEncodeVideo(VIDEO.codec, { width, height: heightOf(format, width), bitrate: VIDEO.bitrate })
}

export async function pictureFile(film: Film) {
  const canvas = document.createElement('canvas')
  draw(canvas, film, film.times.total, film.format.pictureWidth)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('The image could not be made.'))), 'image/png'),
  )
}

/** Returns false when the browser does not allow it. */
export async function copyPicture(file: Promise<Blob>) {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })])
    return true
  } catch {
    return false
  }
}

/** Lets the page answer clicks between two frames. A timer would wait at least 4 ms. */
const breathe = () =>
  new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      port2.close()
      resolve()
    }
    port2.postMessage(0)
  })

async function audioTrack() {
  if (await canEncodeAudio('aac', AUDIO)) return new AudioBufferSource({ codec: 'aac', bitrate: AUDIO.bitrate })
  if (await canEncodeAudio('opus', AUDIO)) return new AudioBufferSource({ codec: 'opus', bitrate: AUDIO.bitrate })
  throw new Error('This browser cannot save the music. Choose “No music” or open the page in Chrome.')
}

/** Draws the video frame by frame, it is not a recording of the screen. Without audio it is silent. */
export async function videoFile(film: Film, audio: AudioBuffer | null, signal: AbortSignal, onProgress: Progress) {
  const { times, format } = film
  const canvas = document.createElement('canvas')
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target })
  const pictures = new CanvasSource(canvas, { ...VIDEO, keyFrameInterval: 2 })
  const track = audio && (await audioTrack())
  draw(canvas, film, 0, format.videoWidth) // gives the canvas its size
  output.addVideoTrack(pictures, { frameRate: FPS })
  if (track) output.addAudioTrack(track)
  try {
    await output.start()
    if (track) {
      await track.add(audio)
      track.close()
    }
    const frames = Math.round(times.total * FPS)
    for (let i = 0; i < frames; i++) {
      draw(canvas, film, i / FPS, format.videoWidth)
      await pictures.add(i / FPS, 1 / FPS)
      if (i % 12) continue
      onProgress(i / frames)
      await breathe()
      signal.throwIfAborted()
    }
    signal.throwIfAborted()
    pictures.close()
    await output.finalize()
  } catch (problem) {
    if (output.state !== 'canceled' && output.state !== 'finalized') await output.cancel().catch(() => {})
    throw problem
  }
  if (!target.buffer) throw new Error('The video could not be made.')
  return new Blob([target.buffer], { type: 'video/mp4' })
}

export function download(blob: Blob, name: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}

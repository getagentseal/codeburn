export const RATE = 48000
const TAU = Math.PI * 2
const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x))
const frequency = (note: number) => 440 * 2 ** ((note - 69) / 12)
const hold = (x: number, length: number, attack: number, release: number) => Math.min(1, x / attack) * clamp((length - x) / release)
const spread = (j: number, width: number) => (j - 1.5) * width

/** The sound of an instrument, x seconds after the note began. */
type Wave = (x: number) => number
interface Mix {
  /** -1 left, 1 right. */
  pan?: number
  /** How much goes into the room. */
  send?: number
  /** Steps back on every kick. */
  duck?: boolean
}
export type Synth = ReturnType<typeof createSynth>

/** The instruments and the mixing desk. Times are in seconds, notes are MIDI numbers. */
export function createSynth(seconds: number) {
  const N = Math.ceil((seconds + 0.05) * RATE)
  const buffer = () => new Float32Array(N)
  const dry = [buffer(), buffer()]
  const pumped = [buffer(), buffer()]
  const sent = [buffer(), buffer()]
  const pump = buffer().fill(1)

  let seed = 7
  const noiseSample = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1

  function put(start: number, length: number, volume: number, sample: Wave, { pan = 0, send = 0.15, duck = false }: Mix = {}) {
    const first = Math.round(start * RATE)
    const n = Math.min(N - first, Math.round(length * RATE))
    const side = Math.min(1, Math.max(-1, pan))
    const left = volume * Math.sqrt(1 - side)
    const right = volume * Math.sqrt(1 + side)
    const [L, R] = duck ? pumped : dry
    const [sendL, sendR] = sent
    for (let i = Math.max(0, -first); i < n; i++) {
      const v = sample(i / RATE)
      const k = first + i
      L[k] += v * left
      R[k] += v * right
      sendL[k] += v * left * send
      sendR[k] += v * right * send
    }
  }

  /** A sawtooth without the harsh edges of a digital one. */
  function saw(hz: number) {
    const step = hz / RATE
    let phase = Math.abs(noiseSample())
    return () => {
      phase += step
      if (phase >= 1) phase -= 1
      let v = 2 * phase - 1
      if (phase < step) {
        const q = phase / step
        v -= q + q - q * q - 1
      } else if (phase > 1 - step) {
        const q = (phase - 1) / step
        v -= q * q + q + q + 1
      }
      return v
    }
  }
  function lowPass(resonance = 0.7) {
    const k = 1 / resonance
    let a = 0
    let b = 0
    let cutoff = 0
    let g = 0
    return (x: number, hz: number) => {
      if (hz !== cutoff) {
        cutoff = hz
        g = Math.tan((Math.PI * Math.min(hz, 18000)) / RATE)
      }
      const high = (x - (k + g) * a - b) / (1 + g * (g + k))
      const m = g * high + a
      a = m + g * high
      const y = g * m + b
      b = y + g * m
      return y
    }
  }
  function noise(t: number, length: number, volume: number, cutoff: number, decay: number, options?: Mix) {
    const low = lowPass(1.1)
    const body = lowPass(0.7)
    const sample = (x: number) => {
      const y = low(noiseSample(), cutoff)
      return (y - body(y, cutoff * 0.45)) * Math.exp(-x / decay)
    }
    put(t, length, volume, sample, options)
  }

  function kick(t: number, volume: number, pitch = 45, decay = 0.14) {
    let phase = 0
    const sample = (x: number) => {
      phase += (TAU * (pitch + 95 * Math.exp(-x / 0.025))) / RATE
      return Math.min(1, x / 0.0015) * Math.exp(-x / decay) * Math.sin(phase)
    }
    put(t, 0.45, volume, sample, { send: 0.02 })
    const first = Math.round(t * RATE)
    const n = 0.26 * RATE
    for (let i = 0; i < n && first + i < N; i++) pump[first + i] = Math.min(pump[first + i], 0.4 + (0.6 * i) / n)
  }
  function hat(t: number, volume: number, decay = 0.018, pan = 0.2) {
    let a = 0
    let b = 0
    const sample = (x: number) => {
      const n = noiseSample()
      const once = n - a
      const twice = once - b
      a = n
      b = once
      return twice * 0.5 * Math.exp(-x / decay)
    }
    put(t, decay * 7, volume, sample, { pan, send: 0.08 })
  }
  function snap(t: number, volume: number) {
    for (const [late, gain, pan] of [[0, 0.5, -0.2], [0.011, 0.7, 0.2], [0.021, 1, 0]]) {
      noise(t + late, 0.16, volume * gain, 2600, 0.022, { pan, send: 0.55 })
    }
    put(t + 0.021, 0.05, volume * 0.35, x => Math.exp(-x / 0.008) * Math.sin(TAU * 1450 * x), { send: 0.4 })
  }
  function clap(t: number, volume: number) {
    for (const [late, gain, decay] of [[0, 0.6, 0.006], [0.009, 0.6, 0.006], [0.019, 1, 0.07]]) {
      noise(t + late, 0.24, volume * gain, 1900, decay, { send: 0.4 })
    }
  }

  function bass(t: number, length: number, note: number, volume: number) {
    const w = TAU * frequency(note)
    const sample = (x: number) => {
      const bright = 0.35 + 0.65 * Math.exp(-x / 0.12)
      return hold(x, length, 0.006, 0.04) * (Math.sin(w * x) + (0.45 * Math.sin(2 * w * x) + 0.22 * Math.sin(3 * w * x)) * bright)
    }
    put(t, length, volume, sample, { send: 0.03, duck: true })
  }
  function growl(t: number, length: number, note: number, volume: number, open: number) {
    const wave = saw(frequency(note))
    const low = lowPass(1.6)
    const w = TAU * frequency(note)
    const sample = (x: number) => hold(x, length, 0.004, 0.03) * (low(wave(), 160 + open * Math.exp(-x / 0.11)) + 0.6 * Math.sin(w * x))
    put(t, length, volume, sample, { send: 0.03, duck: true })
  }
  function pluck(t: number, note: number, volume: number, pan = 0, decay = 0.3, send = 0.35) {
    const w = TAU * frequency(note)
    const sample = (x: number) => Math.min(1, x / 0.003) * Math.exp(-x / decay) * Math.sin(w * x + 2.2 * Math.exp(-x / 0.08) * Math.sin(w * 2 * x))
    put(t, decay * 4.5, volume, sample, { pan, send })
  }
  function keys(t: number, note: number, volume: number, pan = 0, decay = 0.55) {
    const w = TAU * frequency(note)
    const sample = (x: number) => {
      const tone = Math.sin(w * x + 0.9 * Math.exp(-x / 0.25) * Math.sin(w * x))
      return Math.min(1, x / 0.004) * Math.exp(-x / decay) * (tone + 0.12 * Math.exp(-x / 0.05) * Math.sin(w * 7 * x))
    }
    put(t, decay * 4, volume, sample, { pan, send: 0.3 })
  }
  function stab(t: number, chord: number[], volume: number, open: number, decay = 0.13) {
    chord.forEach((note, j) => {
      const a = saw(frequency(note))
      const b = saw(frequency(note) * 1.007)
      const low = lowPass(1.2)
      const sample = (x: number) => Math.min(1, x / 0.003) * Math.exp(-x / decay) * low(a() + b(), 300 + open * Math.exp(-x / 0.09))
      put(t, decay * 5, volume, sample, { pan: spread(j, 0.35), send: 0.35, duck: true })
    })
  }
  function bow(t: number, length: number, note: number, volume: number, pan: number, cutoff = 2600, attack = 0.014) {
    const strings = [0.995, 1, 1.006].map(detune => saw(frequency(note) * detune))
    const low = lowPass(0.8)
    const body = lowPass(0.7)
    const sample = (x: number) => {
      const y = low(strings[0]() + strings[1]() + strings[2](), cutoff * (0.55 + 0.45 * Math.min(1, x / 0.05)))
      return hold(x, length + 0.06, attack, 0.07) * (y - body(y, 110))
    }
    put(t, length + 0.06, volume, sample, { pan, send: 0.45 })
  }
  function pulse(t: number, length: number, note: number, volume: number, duty = 0.5, pan = 0) {
    const step = frequency(note) / RATE
    let phase = 0
    let smooth = 0
    const sample = (x: number) => {
      phase += step
      phase -= Math.floor(phase)
      smooth += ((phase < duty ? 1 : -1) - smooth) * 0.5
      return smooth * hold(x, length, 0.002, 0.02) * (0.45 + 0.55 * Math.exp(-x / 0.12))
    }
    put(t, length, volume, sample, { pan, send: 0.18 })
  }
  function triangle(t: number, length: number, note: number, volume: number) {
    const step = frequency(note) / RATE
    let phase = 0
    const sample = (x: number) => {
      phase += step
      phase -= Math.floor(phase)
      return (4 * Math.abs(phase - 0.5) - 1) * hold(x, length, 0.004, 0.03)
    }
    put(t, length, volume, sample, { send: 0.02, duck: true })
  }
  function pad(t: number, length: number, chord: number[], volume: number) {
    chord.forEach((note, j) => {
      const w = TAU * frequency(note)
      const sample = (x: number) => hold(x, length, 0.35, 0.4) * (Math.sin(w * x) + 0.35 * Math.sin(2 * w * 1.002 * x) + 0.15 * Math.sin(3 * w * x))
      put(t, length, volume, sample, { pan: spread(j, 0.4), send: 0.3, duck: true })
    })
  }

  /** A small room: four echoes that answer themselves, then two filters that blur them. */
  function room(input: Float32Array, echoes: number[]) {
    const output = buffer()
    for (const delay of echoes) {
      const line = new Float32Array(delay)
      let p = 0
      let damped = 0
      for (let i = 0; i < N; i++) {
        const y = line[p]
        damped += (y - damped) * 0.6
        line[p] = input[i] + damped * 0.78
        output[i] += y * 0.25
        if (++p === delay) p = 0
      }
    }
    for (const delay of [556, 225]) {
      const line = new Float32Array(delay)
      let p = 0
      for (let i = 0; i < N; i++) {
        const y = line[p]
        const v = output[i]
        output[i] = y - v * 0.5
        line[p] = v + y * 0.5
        if (++p === delay) p = 0
      }
    }
    return output
  }
  const limit = (x: number) => {
    const a = Math.abs(x)
    return a < 0.6 ? x : Math.sign(x) * (0.6 + 0.3 * Math.tanh((a - 0.6) / 0.3))
  }
  /** Mixes everything, takes out the rumble, sets the loudness and fades the last second. */
  function finish() {
    const wet = [room(sent[0], [1687, 1601, 2053, 2251]), room(sent[1], [1723, 1559, 2099, 2203])]
    let energy = 0
    dry.forEach((channel, side) => {
      const rumble = lowPass(0.7)
      for (let i = 0; i < N; i++) {
        const v = channel[i] + pumped[side][i] * pump[i] + wet[side][i] * 0.5
        channel[i] = v - rumble(v, 28)
        energy += channel[i] * channel[i]
      }
    })
    const gain = 0.15 / Math.sqrt(energy / 2 / N)
    const fadeAt = N - Math.round(1.1 * RATE)
    for (const channel of dry) {
      for (let i = 0; i < N; i++) {
        const fade = i > fadeAt ? Math.pow((N - i) / (N - fadeAt), 1.5) : 1
        channel[i] = limit(channel[i] * gain) * fade
      }
    }
    return dry
  }
  return { noise, kick, hat, snap, clap, bass, growl, pluck, keys, stab, bow, pulse, triangle, pad, finish }
}

import type { Canvas2D, Format, PartName, Recap, Timetable } from '../types.js'
import { chance, clamp, css, easeInOut, easeOut, mix, number, plural, ramp, short } from './math.js'
import { tag } from './paint.js'
import { lengthOf, sizeFor, sprite, write } from './pixels.js'
import { onCard, startOf } from './timetable.js'
import { brief, heading, sentence } from './words.js'

/** Units in one pixel of the game. */
const PIXEL = 5
/** Pixels that the world moves in a second. */
const SPEED = 62
const NIGHT = '#170d33'
const WHITE = '#fff7e8'
const GOLD = '#ffd02e'
const ORANGE = '#ff6a1a'
const CREW = ['#ff6a1a', '#35d0ba', '#ffd02e', '#ff5fa2', '#7c9cff', '#a3e635']

const HEAD = ['...oooooo...', '..oooooooo..', '.oooooooooo.', '.oookkkkkko.', '.ookkkwkkwk.', '.ookkkwkkwk.', '.oookkkkkko.', '..oooooooo..', '..oooddooo..', '.ooooddoooo.', '.oooooooooo.']
const STEPS = [
  ['..bbb..bbb..', '.bbb....bbb.', '.ww......ww.'],
  ['...bbbbbb...', '....bbbb....', '....wwww....'],
]
const STAND = ['..bbb..bbb..', '..bbb..bbb..', '..www..www..']
const TALL = HEAD.length + STAND.length
const COIN = ['..yy..', '.yyyd.', 'yyyydd', 'yyyydd', '.yyyd.', '..yy..']
const SLIM = ['..yd..', '..yd..', '..yd..', '..yd..', '..yd..', '..yd..']

interface Screen {
  c: Canvas2D
  w: number
  h: number
  /** The first row that a story does not cover. */
  top: number
}
const screens = new Map<string, Canvas2D>()
function screenOf({ key, W, H, top }: Format): Screen {
  const [w, h] = [W / PIXEL, H / PIXEL]
  if (!screens.has(key)) screens.set(key, Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d')!)
  return { c: screens.get(key)!, w, h, top: top / PIXEL }
}

const hero = (c: Canvas2D, x: number, y: number, step: number, color = ORANGE, size = 1) =>
  sprite(c, [...HEAD, ...(step < 0 ? STAND : STEPS[Math.floor(step) % 2])], x, y - TALL * size, { o: color, d: '#00000055', k: '#1c1038', w: WHITE, b: '#3a4ad8' }, size)

/** Sky, sun and hills. `hour` goes from 0 (midnight) to 1. Without `moved` it is a still night sky. */
function sky({ c, w, h }: Screen, hour: number, moved?: number) {
  const light = clamp(1.25 - Math.abs(hour - 0.5) * 3.4)
  const bands = 9
  for (let i = 0; i < bands; i++) {
    const day = ramp(['#3c2a8c', '#8f3fb0', '#ff5f8f', '#ff9a5a', '#ffd07a'], i / (bands - 1))
    const night = ramp([NIGHT, '#2a1a5e', '#4a2a7e'], i / (bands - 1))
    c.fillStyle = css([0, 1, 2].map(k => mix(night[k], day[k], light)) as [number, number, number])
    c.fillRect(0, Math.floor((i * h) / bands), w, Math.ceil(h / bands) + 1)
  }
  c.fillStyle = WHITE
  if (light < 0.6) for (let i = 0; i < 36; i++) if (chance(i + 9) > light) c.fillRect(Math.floor(chance(i) * w), Math.floor(chance(i + 77) * h * 0.6), 1, 1)
  const disc = (angle: number, radius: number, color: string) => {
    const [cx, cy] = [Math.round(w * 0.5 + Math.cos(angle) * w * 0.4), Math.round(h * 0.86 - Math.sin(angle) * h * 0.4)]
    c.fillStyle = color
    for (let row = -radius; row <= radius; row++) {
      const half = Math.round(Math.sqrt(radius * radius - row * row))
      c.fillRect(cx - half, cy + row, 2 * half, 1)
    }
  }
  if (moved !== undefined) {
    disc(Math.PI * (1.5 - 2 * hour), Math.round(h * 0.09), '#fff0c0')
    disc(Math.PI * (2.5 - 2 * hour), Math.round(h * 0.05), '#d8ccff')
  }
  for (const [depth, height, color] of [[0.15, 0.34, '#5a2f8f'], [0.35, 0.24, '#40216f']] as const) {
    c.fillStyle = color
    for (let x = 0; x < w; x += 2) {
      const at = x + (moved ?? 0) * depth
      const up = h * height * (0.62 + 0.24 * Math.sin(at / 37) + 0.14 * Math.sin(at / 13 + 2))
      c.fillRect(x, Math.round(h - up), 2, h)
    }
  }
}

/** The ground is the year itself: the more work on a day, the higher. */
function groundOf(f: Recap, h: number, long: number) {
  const n = f.all.length
  const wide = Math.max(4, long / n)
  return {
    wide,
    heightAt: (x: number) => Math.round(h * (0.08 + 0.13 * f.rank[clamp(Math.floor(x / wide), 0, n - 1)])),
  }
}
type Ground = ReturnType<typeof groundOf>

function soil({ c, w, h }: Screen, topAt: (x: number) => number) {
  for (let x = 0; x < w; x++) {
    const up = topAt(x)
    c.fillStyle = '#1f1245'
    c.fillRect(x, h - up, 1, up)
    c.fillStyle = '#ff8f5a'
    c.fillRect(x, h - up, 1, 2)
  }
}

interface Moment {
  f: Recap
  screen: Screen
  ground: Ground
  /** Seconds since the scene began, and how long it takes. */
  p: number
  length: number
  moved: number
  /** Height of the ground under this place of the screen. */
  under: (x: number) => number
  /** Room for a picture between the words and the ground. */
  area: { y: number; h: number }
}
const HERO = 0.3
/** The usual hour: the sun stands on the right, below the words. */
const NOON = 0.62

/** Coins lie over the days with work. The runner collects them. */
function coins({ f, screen: { c, w, h }, ground, p, moved, under }: Moment) {
  const first = Math.floor(moved / ground.wide)
  for (let day = first; day <= first + w / ground.wide + 1; day++) {
    if (day % 3 || !f.all[day]?.[1]) continue
    const x = Math.round((day + 0.5) * ground.wide - moved)
    if (x < w * HERO + 6) continue
    const y = h - under(x) - 18 - Math.round(8 * Math.abs(Math.sin(day / 7)))
    sprite(c, [COIN, SLIM][Math.floor(p * 6 + day) % 2], x - 3, y, { y: GOLD, d: '#c9771a' })
  }
}

/** Every logo falls onto the line of what was found. */
function items({ f, screen: { c, w }, p, area }: Moment, found: { id: string; name?: string }[]) {
  const rows = w < 200 && found.length > 4 ? 2 : 1
  const columns = Math.ceil(found.length / rows)
  const step = Math.min(44, Math.floor((w - 16) / columns))
  const side = Math.floor(Math.min(step * 0.74, (area.h / rows) * 0.74))
  found.forEach(({ id, name }, i) => {
    const u = clamp((p - 0.2 - i * 0.13) / 0.5)
    if (!u) return
    const x = Math.round((w - columns * step) / 2 + (i % columns) * step + (step - side) / 2)
    const y = area.y + Math.floor(i / columns) * (side + (name ? 18 : 8))
    const fall = Math.round((1 - u * u) * (y + side))
    c.fillStyle = WHITE
    c.fillRect(x - 3, y - 3 - fall, side + 6, side + 6)
    const image = f.logos[id]?.light
    if (image?.naturalWidth) c.drawImage(image, x, y - fall, side, side)
    else write(c, id[0], x + side / 2 - 5, y + side / 2 - 7 - fall, NIGHT, { size: 2 })
    if (name) write(c, name.slice(0, 3), x + (side - lengthOf('MAY')) / 2, y + side + 6 - fall, WHITE, { shadow: NIGHT })
  })
}

/** A tower for each month, as high as the steps on a usual day. */
function towers({ f, screen: { c, w }, p, area }: Moment) {
  const { months } = f.growth!
  const most = Math.max(...months.map(({ steps }) => steps))
  const step = Math.min(24, Math.floor((w - 16) / months.length))
  const [left, room] = [Math.round((w - months.length * step) / 2), area.h - 12]
  const named = step > lengthOf('MAY') ? 1 : 2 // narrow towers have room for every second name
  months.forEach(({ name, steps }, i) => {
    const up = Math.round((room * steps) / most / 4) * easeOut((p - 0.1 - i * 0.08) / 0.5)
    c.fillStyle = i && i < months.length - 1 ? CREW[4] : GOLD
    for (let row = 0; row < up; row++) c.fillRect(left + i * step + 1, area.y + room - (row + 1) * 4, step - 3, 3)
    if ((months.length - 1 - i) % named === 0) write(c, name.slice(0, 3), left + i * step + (step - 2 - lengthOf('MAY')) / 2, area.y + room + 4, WHITE, { shadow: NIGHT })
  })
}

/** One hundred lamps. As many are lit as edits were right. */
function lamps({ f, screen: { c, w }, p, area }: Moment) {
  const columns = w > 200 ? 20 : 10
  const cell = Math.floor(Math.min((w - 20) / columns, area.h / (100 / columns)))
  const [left, top] = [Math.round((w - columns * cell) / 2), Math.round(area.y + (area.h - (100 / columns) * cell) / 2)]
  for (let i = 0; i < 100; i++) {
    c.fillStyle = i < f.right * easeInOut(p / 1.1) ? CREW[5] : NIGHT
    c.fillRect(left + (i % columns) * cell, top + Math.floor(i / columns) * cell, cell - 1, cell - 1)
  }
}

/** The boss stands large in the middle, the others run beside. */
function team({ f, screen: { c, w, h }, p, moved, under }: Moment) {
  const names = f.boss!.work.split(' and ')
  const label = (text: string, x: number, y: number, color: string) => write(c, text, Math.round(Math.min(x - lengthOf(text) / 2, w - lengthOf(text) - 2)), Math.round(y), color, { shadow: NIGHT })
  names.forEach((name, i) => {
    const x = w * (names.length > 1 ? 0.3 + 0.56 * i : 0.82) - (1 - easeOut((p - 0.3 - i * 0.1) / 0.6)) * w
    const y = h - under(x)
    hero(c, x - 12, y, moved / 7 + i, CREW[1 + 3 * i], 2)
    label(name, x, y - 2 * TALL - 10, WHITE)
  })
  const [x, y] = [w * 0.58, h - under(w * 0.58) - Math.round((1 - easeOut(p / 0.5)) * h)]
  hero(c, x - 18, y, -1, GOLD, 3)
  label(f.boss!.talk, x, y - 3 * TALL - 10, GOLD)
}

/** The helpers run along, one behind the other. */
function crew({ f, screen: { c, w, h }, p, moved, under }: Moment) {
  const n = Math.min(f.helpers, 60)
  const step = Math.min(15, (w * 0.94) / n)
  for (let i = n - 1; i >= 0; i--) {
    const x = w * 0.5 + ((n - 1) / 2 - i) * step - 6 - (1 - easeOut((p - i * 0.03) / 0.7)) * w
    hero(c, x, h - under(x + 6), moved / 7 + i, CREW[i % CREW.length])
  }
}

/** Every step is a block that falls down, as far as there is room for them. */
function blocks({ f, screen: { c, w, h }, p, length, moved, under, area }: Moment) {
  const size = 3
  const columns = Math.ceil(w / size) + 2
  const n = Math.min(f.oneWord, columns * Math.floor(area.h / size))
  for (let i = 0; i < n; i++) {
    const [column, row] = [Math.floor(chance(i) * columns), Math.floor(i / columns)]
    const u = (p - length / 4 - (i / n) * (length * 0.45)) / 0.4
    if (u <= 0) continue
    // a block stays where it fell, so it moves away with the ground
    const wide = columns * size
    const x = ((((column * size - Math.floor(moved)) % wide) + wide) % wide) - size
    const floor = h - under(x) - (row + 1) * size
    c.fillStyle = CREW[Math.floor(chance(i + 0.5) * CREW.length)]
    c.fillRect(x, Math.round(Math.min(1, u * u) * floor), size - 1, size - 1)
  }
}

/** Every pull request is a brick, and in the end all of them are one block. */
function wall({ f, screen: { c, w }, p, length, area }: Moment) {
  const n = Math.min(f.merged, 400)
  const [bw, bh] = n > 200 ? [6, 3] : [10, 5]
  const columns = Math.min(Math.floor((w - 24) / bw), Math.ceil(Math.sqrt((n * bh * 3.4) / bw)))
  const rows = Math.ceil(n / columns)
  const [left, bottom] = [Math.round((w - columns * bw) / 2), Math.round(area.y + (area.h + rows * bh) / 2)]
  if (p > length / 2) {
    c.fillStyle = GOLD
    c.fillRect(left, bottom - rows * bh, columns * bw, rows * bh)
    c.fillStyle = WHITE
    for (let row = 0; row < rows * bh; row++) {
      const x = clamp(Math.round((p - length / 2) * w - row * 0.5), 0, columns * bw)
      c.fillRect(left + x, bottom - rows * bh + row, Math.min(8, columns * bw - x), 1)
    }
    return
  }
  for (let i = 0; i < n; i++) {
    const u = easeOut((p - 0.1 - (i / n) * (length * 0.36)) / 0.35)
    if (u <= 0) continue
    c.fillStyle = CREW[(i * 7) % CREW.length]
    c.fillRect(Math.round(left + (i % columns) * bw + (1 - u) * w), bottom - (Math.floor(i / columns) + 1) * bh, bw - 1, bh - 1)
  }
}

/** The maker of the main model, as the partner of the runner. */
function partner({ f, screen: { c, w }, p, area }: Moment) {
  const image = f.modelLogo && f.logos[f.modelLogo]?.light
  const side = Math.floor(Math.min(area.h * 0.8, 64))
  const [x, y] = [Math.round((w - side) / 2), Math.round(area.y + (area.h - side) / 2 + 3 * Math.sin(p * 5) - (1 - easeOut(p / 0.5)) * 150)]
  c.fillStyle = WHITE
  c.fillRect(x - 6, y - 6, side + 12, side + 12)
  if (image && image.naturalWidth) c.drawImage(image, x, y, side, side)
  else write(c, f.model[0], x + side / 2 - 12, y + side / 2 - 17, NIGHT, { size: 5 })
}

const PICTURES: Partial<Record<PartName, (moment: Moment) => void>> = {
  days: coins,
  growth: towers,
  tools: moment => items(moment, moment.f.tools.top.map(([id]) => ({ id }))),
  main: moment => items(moment, moment.f.months.map(({ tool, name }) => ({ id: tool, name }))),
  helpers: crew,
  word: blocks,
  merged: wall,
  first: lamps,
  boss: team,
  model: partner,
}

/** The words of a scene in two lines, and from when the second one shows. */
function linesOf(f: Recap, name: Exclude<PartName, 'end'>, p: number, length: number): string[] {
  if (name === 'days') {
    const shown = Math.ceil(f.days * easeOut(p / Math.min(1.6, length / 2)))
    return [`${shown} ${plural(shown, 'day')}`, ...(f.streak >= 5 && p > length / 2 ? [`${f.streak} in a row!`] : [])]
  }
  if (name === 'word') return ['One word.', ...(p > length / 4 ? [`${number(f.oneWord)} steps!`] : [])]
  if (name === 'merged') return [`${number(f.merged)} PRs`, ...(p > length / 2 ? ['merged!'] : [])]
  if (name === 'helpers') return [`${number(f.helpers)} helpers`, 'at once!']
  if (name === 'growth') return [`${f.growth!.times}x since ${f.growth!.from.slice(0, 3)}`, 'steps a day'] // short, so it stays big
  const [first, second] = name === 'main' || name === 'first' || name === 'boss' ? brief(f, name) : sentence(f, name)
  return p > 0.35 || name === 'intro' ? [first, second] : [first]
}

function words({ c, w, top }: Screen, lines: string[], most: number) {
  let y = top + 12
  lines.forEach((line, i) => {
    const size = sizeFor(line, most, w - 20)
    write(c, line, 10, y, i ? GOLD : WHITE, { size, shadow: NIGHT })
    y += 9 * size
  })
}

/** The year as an old game: the person runs over their own days. At the end it shows the high score. */
export function arcade(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format, width: number) {
  const screen = screenOf(format)
  const { w, h } = screen
  const end = startOf(T, 'end')
  const ground = groundOf(f, h, end * SPEED)
  const wipe = easeInOut((t - end + 0.15) / 0.5)
  if (wipe < 1) {
    const name = T.parts.findLast(part => part !== 'end' && t >= startOf(T, part)) as Exclude<PartName, 'end'>
    const [start, length] = T[name]!
    const p = t - start
    const run = Math.max(0, t - T.days[0] + 0.5)
    const moved = run * SPEED - w * HERO
    const under = (x: number) => ground.heightAt(x + moved)
    const isRound = name === 'round' // two days at most: a sky that flashes can make people ill
    sky(screen, isRound ? (NOON + easeInOut(p / length) * Math.min(f.round, 2)) % 1 : NOON, moved)
    soil(screen, under)
    const most = w > 200 ? 4 : 3
    const top = screen.top + 12 + 18 * most + 6
    PICTURES[name]?.({ f, screen, ground, p, length, moved, under, area: { y: top, h: h - h * 0.24 - top } })
    if (name !== 'helpers' && name !== 'boss') {
      // over the hills instead of up and down every step
      const near = Array.from({ length: 13 }, (_, i) => under(w * HERO - 4 + i * 2))
      const up = near.reduce((a, b) => a + b, 0) / near.length + 3
      hero(screen.c, w * HERO - 6, h - Math.max(up, under(w * HERO)) - (run > 0 ? Math.abs(Math.sin(t * 8)) * 2 : 0), run > 0 ? moved / 7 + 99 : -1)
    }
    words(screen, linesOf(f, name, p, length), name === 'intro' ? most + 1 : most)
    if (name === 'intro' && p % 0.6 < 0.4) write(screen.c, 'Press start', 11, screen.top + 14 + 18 * (most + 1), WHITE, { shadow: NIGHT })
  }
  if (wipe > 0) {
    screen.c.save()
    screen.c.beginPath()
    screen.c.rect(0, 0, Math.round(w * wipe), h)
    screen.c.clip()
    score(screen, f, T, t - end)
    screen.c.restore()
  }
  c.imageSmoothingEnabled = width < 3 * w // only a small picture looks better smooth
  c.drawImage(screen.c.canvas, 0, 0, format.W, format.H)
  c.imageSmoothingEnabled = true
  const { tall, top, W } = format
  tag(c, f, tall ? 50 : W - 50, tall ? top + 50 : 66, WHITE, t - end - 1.2, { right: !tall, size: tall ? 26 : 21 })
}

function score(screen: Screen, f: Recap, T: Timetable, p: number) {
  const { c, w, h, top } = screen
  const isWide = w > 200
  sky(screen, 0)
  const n = f.all.length
  soil(screen, x => Math.round(h * (0.04 + 0.1 * f.rank[Math.floor((x / w) * n)])))
  let y = top + (isWide ? 10 : 18)
  const { over, head, why } = heading(f)
  write(c, over, 10, y, '#c9b8ff')
  y += 13
  const names = isWide ? [head.join(' ')] : head
  for (const name of names) {
    const size = sizeFor(name, isWide ? 5 : 4, w - 20)
    write(c, name, 10, y, GOLD, { size, shadow: '#b3301c' })
    y += 9 * size
  }
  y += 1
  for (const line of wrap(why, Math.floor((w - 18) / 6))) {
    write(c, line, 10, y, WHITE)
    y += 10
  }
  y += 5
  const facts = onCard(T)
  const right = isWide ? 206 : w - 10
  const row = isWide && facts.length > 7 ? 9 : 10
  facts.forEach((name, i) => {
    if (p < 0.5 + i * T.sixteenth * 2) return
    const [full, label] = brief(f, name)
    const value = short(full, Math.floor((right - 14 - lengthOf(label)) / 6))
    const at = y + i * row
    write(c, label, 10, at, '#c9b8ff')
    write(c, value, right - lengthOf(value), at, i % 2 ? CREW[1] : GOLD)
    c.fillStyle = '#5c469c'
    for (let x = 10 + lengthOf(label) + 5; x < right - lengthOf(value) - 4; x += 4) c.fillRect(x, at + 6, 1, 1)
  })
  const size = isWide ? 5 : 2
  const ground = Math.round(h * 0.86)
  if (isWide || y + facts.length * row + TALL * size + 8 < ground) hero(c, isWide ? w - 88 : w / 2 - 12, ground - Math.round(Math.abs(Math.sin(p * 4)) * (p < 3 ? 4 : 0)), -1, ORANGE, size)
}

function wrap(text: string, most: number) {
  const lines = ['']
  for (const word of text.split(' ').map(word => short(word, most))) {
    const last = lines[lines.length - 1]
    if (last && last.length + word.length + 1 > most) lines.push(word)
    else lines[lines.length - 1] = last ? `${last} ${word}` : word
  }
  return lines
}

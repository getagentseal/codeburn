/// Fine lines and areas: every cell holds two by four dots.

import type { Area, Screen } from './screen.js'
import type { Color } from './theme.js'

const BITS = [[1, 2, 4, 64], [8, 16, 32, 128]]
export const DOTS_ACROSS = 2, DOTS_DOWN = 4

export class DotCanvas {
  readonly columns: number
  readonly rows: number
  private readonly bits: number[]
  private readonly layers: number[]

  constructor(private readonly screen: Screen, private readonly area: Area) {
    this.columns = area.w * DOTS_ACROSS
    this.rows = area.h * DOTS_DOWN
    this.bits = Array<number>(area.w * area.h).fill(0)
    this.layers = Array<number>(area.w * area.h).fill(0)
  }

  /// A cell takes the color of its highest layer.
  set(column: number, row: number, layer = 1): void {
    if (column < 0 || column >= this.columns || row < 0 || row >= this.rows) return
    const cell = Math.floor(row / DOTS_DOWN) * this.area.w + Math.floor(column / DOTS_ACROSS)
    this.bits[cell]! |= BITS[column % DOTS_ACROSS]![row % DOTS_DOWN]!
    this.layers[cell] = Math.max(this.layers[cell]!, layer)
  }

  draw(color: (layer: number, row: number) => Color, plain: (layer: number) => string): void {
    this.bits.forEach((bits, cell) => {
      if (!bits) return
      const row = Math.floor(cell / this.area.w), layer = this.layers[cell]!
      this.screen.put(this.area.x + cell % this.area.w, this.area.y + row, this.screen.chars.plain ? plain(layer) : String.fromCharCode(0x2800 + bits), 'ink', { color: color(layer, row) })
    })
  }
}

/// Values over time as a filled area.
export function filled(screen: Screen, area: Area, values: number[]): void {
  const canvas = new DotCanvas(screen, area), most = Math.max(...values, 1e-9)
  for (let column = 0; column < canvas.columns; column++) {
    const value = values[Math.min(values.length - 1, Math.floor(column * values.length / canvas.columns))] ?? 0
    const height = value > 0 ? Math.max(1, Math.round(value / most * canvas.rows)) : 0
    for (let i = 0; i < height; i++) canvas.set(column, canvas.rows - 1 - i)
  }
  for (let x = 0; x < area.w; x++) screen.put(area.x + x, area.y + area.h - 1, screen.chars.plain ? '_' : '⣀', 'track')
  canvas.draw((_, row) => screen.theme.heat((area.h - row - 0.5) / area.h), () => '#')
}

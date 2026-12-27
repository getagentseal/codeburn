import type { Logo } from '../types.js'
import { PROVIDER_LOGOS } from '../../../app/renderer/assets/providers/index.js'

/** The addresses of a tool's logo, one for a light and one for a dark background. */
export const logoOf = (tool: string) => (Object.hasOwn(PROVIDER_LOGOS, tool) ? PROVIDER_LOGOS[tool] : undefined)

const load = (src: string) =>
  new Promise<HTMLImageElement>(resolve => {
    const image = new Image()
    image.onload = image.onerror = () => resolve(image) // a tool without a picture gets its first letter
    image.src = src
  })

export async function loadLogos(tools: string[]): Promise<Record<string, Logo>> {
  const known = [...new Set(tools)].flatMap(tool => logoOf(tool) ? [[tool, logoOf(tool)!] as const] : [])
  return Object.fromEntries(await Promise.all(known.map(async ([tool, { light, dark }]) => [tool, { light: await load(light), dark: await load(dark) }] as const)))
}

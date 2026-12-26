import antigravity from '../../../app/renderer/assets/providers/antigravity.png'
import claude from '../../../app/renderer/assets/providers/claude.svg'
import cline from '../../../app/renderer/assets/providers/cline.svg'
import codewhale from '../../../app/renderer/assets/providers/codewhale.svg'
import copilot from '../../../app/renderer/assets/providers/copilot-light.svg'
import crush from '../../../app/renderer/assets/providers/crush.png'
import cursor from '../../../app/renderer/assets/providers/cursor-light.svg'
import devin from '../../../app/renderer/assets/providers/devin.png'
import droid from '../../../app/renderer/assets/providers/droid.png'
import forge from '../../../app/renderer/assets/providers/forge.png'
import gemini from '../../../app/renderer/assets/providers/gemini.svg'
import goose from '../../../app/renderer/assets/providers/goose.png'
import grok from '../../../app/renderer/assets/providers/grok-light.svg'
import hermes from '../../../app/renderer/assets/providers/hermes.png'
import ibmBob from '../../../app/renderer/assets/providers/ibm-bob.svg'
import kiloCode from '../../../app/renderer/assets/providers/kilo-code.png'
import kimi from '../../../app/renderer/assets/providers/kimi.svg'
import kiro from '../../../app/renderer/assets/providers/kiro.png'
import mistralVibe from '../../../app/renderer/assets/providers/mistral-vibe.svg'
import mux from '../../../app/renderer/assets/providers/mux.png'
import openai from '../../../app/renderer/assets/providers/openai-light.svg'
import openclaw from '../../../app/renderer/assets/providers/openclaw.jpg'
import opencode from '../../../app/renderer/assets/providers/opencode-light.svg'
import pi from '../../../app/renderer/assets/providers/pi.png'
import qwen from '../../../app/renderer/assets/providers/qwen-light.svg'
import vercelGateway from '../../../app/renderer/assets/providers/vercel-gateway.png'
import warp from '../../../app/renderer/assets/providers/warp.jpg'
import zcode from '../../../app/renderer/assets/providers/zcode.jpg'
import zed from '../../../app/renderer/assets/providers/zed.jpg'
import zerostack from '../../../app/renderer/assets/providers/zerostack.png'

/** Artwork per provider id, the same as in the app (app/renderer/components/ProviderLogo.tsx) for a light background. */
export const LOGOS: Record<string, string> = {
  antigravity,
  claude,
  cline,
  'cline-cli': cline,
  codex: openai,
  codewhale,
  copilot,
  crush,
  cursor,
  'cursor-agent': cursor,
  devin,
  droid,
  forge,
  gemini,
  goose,
  grok: cursor,
  grokbot: grok,
  hermes,
  'ibm-bob': ibmBob,
  'kilo-code': kiloCode,
  kimi,
  kimicode: kimi,
  kiro,
  'mistral-vibe': mistralVibe,
  mux,
  openclaw,
  opencode,
  pi,
  qwen,
  'vercel-gateway': vercelGateway,
  warp,
  zcode,
  zed,
  zerostack,
}

const load = (src: string) =>
  new Promise<HTMLImageElement>(resolve => {
    const image = new Image()
    image.onload = image.onerror = () => resolve(image) // a tool without a picture gets its first letter
    image.src = src
  })

export async function loadLogos(tools: string[]) {
  const known = [...new Set(tools)].filter(tool => Object.hasOwn(LOGOS, tool))
  return Object.fromEntries(await Promise.all(known.map(async tool => [tool, await load(LOGOS[tool])] as const)))
}

import ampDark from './amp-dark.svg'
import ampLight from './amp-light.svg'
import antigravity from './antigravity.svg'
import claude from './claude.svg'
import clineDark from './cline-dark.svg'
import clineLight from './cline-light.svg'
import codewhale from './codewhale.svg'
import codex from './codex.svg'
import commandCodeDark from './command-code-dark.svg'
import commandCodeLight from './command-code-light.svg'
import copilotDark from './copilot-dark.svg'
import copilotLight from './copilot-light.svg'
import crush from './crush.png'
import cursorDark from './cursor-dark.svg'
import cursorLight from './cursor-light.svg'
import devinDark from './devin-dark.svg'
import devinLight from './devin-light.svg'
import droidDark from './droid-dark.svg'
import droidLight from './droid-light.svg'
import dsh from './dsh.svg'
import forgeDark from './forge-dark.svg'
import forgeLight from './forge-light.svg'
import gemini from './gemini.svg'
import gooseDark from './goose-dark.svg'
import gooseLight from './goose-light.svg'
import grokDark from './grok-dark.svg'
import grokLight from './grok-light.svg'
import hermesDark from './hermes-dark.svg'
import hermesLight from './hermes-light.svg'
import ibmBobDark from './ibm-bob-dark.svg'
import ibmBobLight from './ibm-bob-light.svg'
import kiloCodeDark from './kilo-code-dark.svg'
import kiloCodeLight from './kilo-code-light.svg'
import kimiDark from './kimi-dark.svg'
import kimiLight from './kimi-light.svg'
import kiroDark from './kiro-dark.svg'
import kiroLight from './kiro-light.svg'
import lingtaiTuiDark from './lingtai-tui-dark.svg'
import lingtaiTuiLight from './lingtai-tui-light.svg'
import mistralVibe from './mistral-vibe.svg'
import muxDark from './mux-dark.svg'
import muxLight from './mux-light.svg'
import omp from './omp.svg'
import openDesignDark from './open-design-dark.svg'
import openDesignLight from './open-design-light.svg'
import openclaw from './openclaw.svg'
import opencodeDark from './opencode-dark.svg'
import opencodeLight from './opencode-light.svg'
import pi from './pi.svg'
import qwen from './qwen.svg'
import vercelGatewayDark from './vercel-gateway-dark.svg'
import vercelGatewayLight from './vercel-gateway-light.svg'
import warpDark from './warp-dark.svg'
import warpLight from './warp-light.svg'
import zcodeDark from './zcode-dark.svg'
import zcodeLight from './zcode-light.svg'
import zedDark from './zed-dark.svg'
import zedLight from './zed-light.svg'
import zerostackDark from './zerostack-dark.png'
import zerostackLight from './zerostack-light.png'

const both = (logo: string) => ({ light: logo, dark: logo })

/** The mark of each tool, without a tile behind it, for a light and a dark background. The keys are provider ids of the CLI:
 *  some tools have two readers, and Grok Build kept the mark it had as Cursor. Sources: THIRD_PARTY_NOTICES.md. */
export const PROVIDER_LOGOS: Record<string, { light: string; dark: string }> = {
  amp: { light: ampLight, dark: ampDark },
  antigravity: both(antigravity),
  claude: both(claude),
  cline: { light: clineLight, dark: clineDark },
  'cline-cli': { light: clineLight, dark: clineDark },
  codewhale: both(codewhale),
  codex: both(codex),
  'command-code': { light: commandCodeLight, dark: commandCodeDark },
  copilot: { light: copilotLight, dark: copilotDark },
  crush: both(crush),
  cursor: { light: cursorLight, dark: cursorDark },
  'cursor-agent': { light: cursorLight, dark: cursorDark },
  devin: { light: devinLight, dark: devinDark },
  droid: { light: droidLight, dark: droidDark },
  dsh: both(dsh),
  forge: { light: forgeLight, dark: forgeDark },
  gemini: both(gemini),
  goose: { light: gooseLight, dark: gooseDark },
  grok: { light: cursorLight, dark: cursorDark },
  grokbot: { light: grokLight, dark: grokDark },
  hermes: { light: hermesLight, dark: hermesDark },
  'ibm-bob': { light: ibmBobLight, dark: ibmBobDark },
  'kilo-code': { light: kiloCodeLight, dark: kiloCodeDark },
  kimi: { light: kimiLight, dark: kimiDark },
  kimicode: { light: kimiLight, dark: kimiDark },
  kiro: { light: kiroLight, dark: kiroDark },
  'lingtai-tui': { light: lingtaiTuiLight, dark: lingtaiTuiDark },
  'mistral-vibe': both(mistralVibe),
  mux: { light: muxLight, dark: muxDark },
  omp: both(omp),
  'open-design': { light: openDesignLight, dark: openDesignDark },
  openclaw: both(openclaw),
  opencode: { light: opencodeLight, dark: opencodeDark },
  pi: both(pi),
  qwen: both(qwen),
  'vercel-gateway': { light: vercelGatewayLight, dark: vercelGatewayDark },
  warp: { light: warpLight, dark: warpDark },
  zcode: { light: zcodeLight, dark: zcodeDark },
  zed: { light: zedLight, dark: zedDark },
  zerostack: { light: zerostackLight, dark: zerostackDark },
}

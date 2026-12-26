/// Where CodeBurn looks for sessions: the roots the CLI's own providers probe (`probeRoots` in
/// src/providers/<tool>.ts), spelled the way this computer spells them. A provider with several
/// roots is named by the one a reader can act on.

import { homePath } from './platform'

export const WATCHED_TOOLS = [
  { name: 'Claude Code', path: homePath('.claude', 'projects') },
  { name: 'Codex CLI', path: homePath('.codex', 'sessions') },
  { name: 'Grok Build', path: homePath('.grok') },
  { name: 'GitHub Copilot', path: homePath('.copilot') },
  { name: 'OpenCode', path: homePath('.local', 'share', 'opencode') },
  { name: 'Pi', path: homePath('.pi', 'agent', 'sessions') },
]

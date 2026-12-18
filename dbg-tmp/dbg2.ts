import { parseAllSessions } from '../src/parser.js'
const r = await parseAllSessions(undefined, 'claude')
for (const p of r) for (const s of p.sessions) console.log('SESSION', s.sessionId, s.mcpInventory?.length, [...new Set((s.mcpInventory ?? []).map(n => n.split('__')[1]))].length)

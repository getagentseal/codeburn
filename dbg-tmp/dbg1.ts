import { buildArchive } from '/private/tmp/claude-501/-Users-torukmakto-Projects-codeburn/4dd79359-e68d-49d4-b017-c9d62d0ecbaa/scratchpad/notebook-line/rescue/src/archive/build.js'
import { readArchiveStatus } from '/private/tmp/claude-501/-Users-torukmakto-Projects-codeburn/4dd79359-e68d-49d4-b017-c9d62d0ecbaa/scratchpad/notebook-line/rescue/src/archive/status.js'
const d = '/private/tmp/claude-501/-Users-torukmakto-Projects-codeburn/4dd79359-e68d-49d4-b017-c9d62d0ecbaa/scratchpad/rescue-mcp/home/.claude/projects/-Users-torukmakto-Projects-cue/105694e3-a5b1-42b7-a68e-6314d36ca8a4/subagents/'
const paths = [d + 'agent-a4d0ba993079546c0.jsonl', d + 'agent-a8781c31cf943d8c5.jsonl']
console.log(JSON.stringify(await buildArchive()).slice(0, 300))
const r: any = await readArchiveStatus(paths)
if (r.reason) console.log(r)
else for (const [p, f] of r.files) console.log(p.slice(-30), f.mcpInventory.length, [...new Set(f.mcpInventory.map((n: string) => n.split('__')[1]))])

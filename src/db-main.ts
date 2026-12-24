// What keeps the database up to date, `db refresh` and `db watch`, as a program of its own (see cli.ts). It loads 123 modules
// where main.ts loads 1,270: no screens, no sharing, no MCP. Each update in a process of its own starts 0.2 s sooner.
import { databaseCommand } from './db/cli.js'

// The reader closed the pipe early, as in main.ts.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err
  process.exit(0)
})

await databaseCommand(process.argv.slice(3), () => { throw new Error('No reports here') })

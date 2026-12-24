// The Spend and Compare screens of a few made-up homes (random-home.ts), from the stored sums and from the logs.
import { afterEach, expect, it } from 'vitest'
import { alike, world, type Server } from './db-route-world.js'
import { randomHome, randomQuestions } from './random-home.js'

let w: ReturnType<typeof world>
let servers: Server[] = []
const [kinds, answered] = [new Set<string>(), new Set<string>()]
afterEach(async () => {
  for (const { pid } of servers) process.kill(pid, 'SIGKILL')
  servers = []
  await w.end()
}, 30_000)

// 2: a session in the logs of two folders. 19: a turn without its prompt. 20: folders that cost the same. 44: one log with two pieces in one folder.
it.each([2, 19, 20, 44])('says what the logs say of home %i, also after some logs are deleted', async seed => {
  w = world()
  const made = randomHome(w.home, seed)
  const logs = w.logs()
  servers.push(logs)
  const output = async (args: string[]) => JSON.parse((await logs.ask(args)).output)
  const cohort = (tool: string) => output(['compare', '--format', 'cohort-json', '--period', 'lifetime', '--provider', tool])
  const { models, projects } = await cohort('all')
  const flow = await output(['spend', '--format', 'flow-json', '--period', 'lifetime'])
  const asked = randomQuestions(seed, { tools: [], models: { all: models.map((m: { model: string }) => m.model) }, rows: flow.models.map((m: { id: string }) => m.id), folders: projects.map((p: { id: string }) => p.id) })
  // The resident server of the old way refuses two periods.
  w.refresh()
  const sessions = w.sessions()
  servers.push(sessions)
  const right = []
  for (const { args } of asked) right.push(await (args[0] === 'compare-periods' ? sessions : logs).ask(args))
  made.remove()
  w.refresh()
  w.note({}, -1000)
  const mine = w.server()
  servers.push(mine)
  for (const [i, { what, args }] of asked.entries()) {
    const answer = await mine.ask(args)
    if (answer.source !== 'database') continue
    answered.add(what)
    expect(right[i]!.ok, `${args.join(' ')}: ${right[i]!.error}`).toBe(true)
    alike(JSON.parse(answer.output), JSON.parse(right[i]!.output), args.join(' '))
  }
  for (const { what } of asked) kinds.add(what)
}, 120_000)

it('answers every kind of question of some home', () => expect(answered).toEqual(kinds))

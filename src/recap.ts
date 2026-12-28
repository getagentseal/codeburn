import { toDateString, type DailyEntry } from './daily-cache.js'
import type { DeviceUsage } from './sharing/host.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { BASH_TOOLS } from './classifier.js'
import { getShortModelName, isPublicModelName, modelRowKey, withoutRoute } from './models.js'
import { SYSTEM_PROMPT } from './opening-prompt.js'
import { AGGREGATE_ONLY_PROVIDERS, mergeProjectSplits } from './parser.js'
import { providerDisplayName } from './providers/index.js'
import type { RecapData, RecapPeriod } from './recap-types.js'
import { buildPrAttribution } from './sessions-report.js'
import type { DateRange, ParsedApiCall, ProjectSummary, SessionSummary } from './types.js'

const DAY_MS = 86_400_000
const HALF_HOUR_MS = 30 * 60_000
const MONTH = 30
/// How many models, and how many families of the remaining ones, get a colour of their own.
const BANDS = 3
/// Fewer days than this are no recap to offer anyone.
const WEEK = 7
/// More points than this make the bands too thin to carry a name.
const POINTS = 12
const OTHERS = 'Others'
/// A helper that is silent for longer than this counts as finished.
const HELPER_PAUSE_MS = 10 * 60_000
/// How long steps are still credited to the prompt before them.
const FOLLOWED_MS = 12 * 60 * 60_000
/// Fewer prompts than this are not a conversation.
const CONVERSATION = 5
/// Claude Code writes this prompt itself when it has summarized a long conversation.
const CONTINUED = /^(?:<artifact-content-authored-by-others\/>\s*)?(?:This session is being continued|The summarized conversation)/
const ONE_WORD = /^\p{L}[\p{L}'’-]*[.!?…]*$/u

/// These tools delete their own logs after about a month, so what CodeBurn had not saved by then is missing.
const FORGETFUL = ['claude', 'gemini']
/// This many days of them within a month show that nothing was deleted from then on.
const ENOUGH = 10

const daysBefore = (now: Date, n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n)
const sum = (values: Iterable<number>) => [...values].reduce((total, n) => total + n, 0)
const add = <K>(counts: Map<K, number>, key: K, n = 1) => counts.set(key, (counts.get(key) ?? 0) + n)
const ranked = <K>(counts: Map<K, number>) => [...counts].sort((a, b) => b[1] - a[1])

/// Two weeks of January do not make a year yet, so until the end of January the recap is about the year before.
const yearOf = (now: Date) => daysBefore(now, MONTH).getFullYear()

/// What has to be read for the recap of `period`.
export function recapRange(period: RecapPeriod, now = new Date()): DateRange {
  const start = period === '30days' ? daysBefore(now, MONTH - 1) : new Date(yearOf(now), 0, 1)
  return { start, end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999) }
}

const dayNumber = (date: string) => Date.parse(date) / DAY_MS
const spanOf = (dates: string[]) => dayNumber(dates.at(-1)!) - dayNumber(dates[0]!) + 1

type ActiveDay = Pick<DailyEntry, 'date' | 'calls'>
type RecapDay = Pick<DailyEntry, 'date' | 'calls' | 'providers' | 'editTurns' | 'oneShotTurns'> & {
  models: Record<string, { calls: number }>
}

// Daily peer history is a rolling window, even for custom queries. Restrict it
// before deciding whether the year is long enough. Never use session details.
export function peerRecapDays(devices: DeviceUsage[], range: DateRange): RecapDay[] {
  const from = toDateString(range.start), to = toDateString(range.end)
  const days: RecapDay[] = []
  for (const device of devices) {
    const daily = device.payload?.history?.daily
    if (device.local || device.error !== undefined || !Array.isArray(daily)) continue
    for (const row of daily) {
      const date = row?.date, calls = row?.calls
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date > to) continue
      if (typeof calls !== 'number' || !Number.isSafeInteger(calls) || calls <= 0) continue
      // Peers send at most five model rows. Keep the unassigned calls in Others.
      const counts = new Map<string, number>()
      let left = calls
      for (const model of Array.isArray(row.topModels) ? row.topModels : []) {
        if (typeof model?.name !== 'string' || !Number.isSafeInteger(model.calls) || model.calls <= 0) continue
        const n = Math.min(left, model.calls)
        add(counts, publicModel(model.name), n)
        left -= n
        if (!left) break
      }
      if (left) add(counts, OTHERS, left)
      days.push({ date, calls, models: Object.fromEntries([...counts].map(([key, n]) => [key, { calls: n }])), providers: {}, editTurns: 0, oneShotTurns: 0 })
    }
  }
  return days
}

// A combined film uses only facts available across machines. Do not present
// the local computer's providers, edit rates or sessions as team-wide facts.
export function mergeRecapDays(local: DailyEntry[], peers: RecapDay[]): RecapDay[] {
  const merged = new Map<string, RecapDay>()
  for (const day of [...local, ...peers]) {
    const sum: RecapDay = merged.get(day.date) ?? {
      date: day.date, calls: 0, models: Object.create(null), providers: {}, editTurns: 0, oneShotTurns: 0,
    }
    sum.calls += day.calls
    for (const [name, { calls }] of Object.entries(day.models)) {
      const model = sum.models[name] ??= { calls: 0 }
      model.calls += calls
    }
    merged.set(day.date, sum)
  }
  return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/// Every date from the first to the last day with work. A history shorter than a month is shown as the last 30 days.
function recapDates(days: ActiveDay[], period: RecapPeriod, now: Date): string[] {
  const active = days.filter(day => day.calls > 0).map(day => day.date).sort()
  const year = active.filter(date => date.startsWith(`${yearOf(now)}-`))
  const month = toDateString(daysBefore(now, MONTH - 1))
  const dates = period === 'year' && year.length > 0 && spanOf(year) > MONTH ? year : active.filter(date => date >= month)
  if (dates.length === 0) return []
  const first = dayNumber(dates[0]!)
  return Array.from({ length: spanOf(dates) }, (_, i) => new Date((first + i) * DAY_MS).toISOString().slice(0, 10))
}

/// The recap there is to offer: the one of `year`, or of the last 30 days (`null`). Nothing where there is too little to look back on.
export function recapOffer(days: ActiveDay[], now = new Date()): { year: number | null } | undefined {
  const { length } = recapDates(days, 'year', now)
  return length < WEEK ? undefined : { year: length > MONTH ? yearOf(now) : null }
}

/// A name that only this computer knows, such as a private deployment, could tell who the person works for.
function publicModel(name: string): string {
  const model = getShortModelName(withoutRoute(name))
  return isPublicModelName(model) ? model : OTHERS
}

function modelsOf(day: RecapDay | undefined): Map<string, number> {
  const models = new Map<string, number>()
  for (const [name, { calls }] of Object.entries(day?.models ?? {})) if (calls > 0) add(models, publicModel(name), calls)
  return models
}

/// "Opus 5.5" is an Opus, "GPT-5.5" a GPT.
const familyOf = (model: string) => /^[a-z]{2,}(?= |-?v?\d)/i.exec(model)?.[0] ?? model

type Step = { at: number; model: string }
type Prompt = { at: number; text: string }
type Conversation = { parent?: string; helper: boolean; steps: Step[]; prompts: Prompt[] }

const isHelper = (session: SessionSummary) =>
  session.isSidechain === true || session.lineage?.role === 'child' || session.agentType !== undefined || session.agentName !== undefined

/// The surviving sessions of the period. One session can be split over several projects, so its parts are joined again.
function readSessions(projects: ProjectSummary[], dates: Set<string>) {
  const conversations = new Map<string, Conversation>()
  const hours = Array.from({ length: 24 }, () => 0)
  const hoursOfDay = new Map<string, Set<number>>()
  let commands = 0

  const conversation = (key: string, helper: boolean, parent?: string): Conversation => {
    let found = conversations.get(key)
    if (!found) conversations.set(key, found = { helper, parent, steps: [], prompts: [] })
    return found
  }
  const readCall = (call: ParsedApiCall, key: string, own: Conversation) => {
    const time = new Date(call.timestamp)
    const weight = behavioralCallWeight(call)
    if (weight === 0 || Number.isNaN(time.getTime())) return
    const date = toDateString(time)
    if (!dates.has(date)) return
    const hour = time.getHours()
    hours[hour]! += weight
    const seen = hoursOfDay.get(date)
    if (seen) seen.add(hour)
    else hoursOfDay.set(date, new Set([hour]))
    for (const tool of call.tools) if (BASH_TOOLS.has(tool)) commands++
    // Copilot keeps the calls of its helpers in the session that started them.
    const by = call.helperRun ? conversation(`${key}:${call.helperRun}`, true, key) : own
    by.steps.push({ at: time.getTime(), model: publicModel(modelRowKey(call.model)) })
  }

  for (const project of projects) {
    for (const session of project.sessions) {
      const provider = session.turns.find(turn => turn.assistantCalls.length > 0)?.assistantCalls[0]!.provider
      if (!provider || AGGREGATE_ONLY_PROVIDERS.has(provider)) continue
      const key = `${provider}:${session.sessionId}`
      const parent = session.parentSessionId ?? session.lineage?.parentSessionId
      const own = conversation(key, isHelper(session), parent && `${provider}:${parent}`)
      for (const turn of session.turns) {
        const text = turn.userMessage.trim()
        const at = Date.parse(turn.timestamp || turn.assistantCalls[0]?.timestamp || '')
        const typed = text !== '' && !turn.projectContinuation && !SYSTEM_PROMPT.test(text) && !CONTINUED.test(text)
        if (typed && !Number.isNaN(at)) own.prompts.push({ at, text })
        for (const call of turn.assistantCalls) readCall(call, key, own)
      }
    }
  }
  for (const { steps, prompts } of conversations.values()) {
    steps.sort((a, b) => a.at - b.at)
    prompts.sort((a, b) => a.at - b.at)
  }
  return { conversations, hours, hoursOfDay, commands }
}

/// The most helpers at work in the same moment, and its day.
function mostHelpers(helpers: Conversation[]): { n: number; date: string | null } {
  const changes: [at: number, by: 1 | -1][] = []
  for (const { steps } of helpers) {
    steps.forEach(({ at }, i) => {
      if (i === 0 || at - steps[i - 1]!.at > HELPER_PAUSE_MS) changes.push([at, 1])
      if (i === steps.length - 1 || steps[i + 1]!.at - at > HELPER_PAUSE_MS) changes.push([at, -1])
    })
  }
  changes.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  let running = 0
  let most = { n: 0, date: null as string | null }
  for (const [at, by] of changes) {
    running += by
    if (running > most.n) most = { n: running, date: toDateString(new Date(at)) }
  }
  return most
}

/// The prompt of a single word that most steps followed: its own, and those of the helpers it started.
function longestWord(conversations: Map<string, Conversation>): RecapData['facts']['word'] {
  const helpersOf = new Map<Conversation, Conversation[]>()
  for (const helper of conversations.values()) {
    if (!helper.helper || helper.steps.length === 0) continue
    let root: Conversation | undefined = helper
    for (let depth = 0; root?.helper && depth < 20; depth++) root = root.parent === undefined ? undefined : conversations.get(root.parent)
    if (root && !root.helper) helpersOf.set(root, [...helpersOf.get(root) ?? [], helper])
  }
  let best: RecapData['facts']['word']
  for (const person of conversations.values()) {
    if (person.helper) continue
    person.prompts.forEach(({ at, text }, i) => {
      if (!ONE_WORD.test(text)) return
      const end = at + FOLLOWED_MS
      const next = Math.min(person.prompts[i + 1]?.at ?? end, end)
      const started = (helpersOf.get(person) ?? []).filter(({ steps }) => steps[0]!.at >= at && steps[0]!.at < next)
      const followed = [
        ...person.steps.filter(step => step.at >= at && step.at < next),
        ...started.flatMap(({ steps }) => steps.filter(step => step.at < end)),
      ]
      if (followed.length <= (best?.steps ?? 0)) return
      const last = followed.reduce((latest, step) => Math.max(latest, step.at), at)
      const half = Array.from({ length: Math.floor((last - at) / HALF_HOUR_MS) + 1 }, () => 0)
      for (const step of followed) half[Math.floor((step.at - at) / HALF_HOUR_MS)]!++
      best = { date: toDateString(new Date(at)), steps: followed.length, half }
    })
  }
  return best
}

/// Set when the person now mostly talks to one kind of model, and helpers of another kind do most of the work.
function bossOf(conversations: Conversation[], since: number): RecapData['facts']['boss'] {
  const answers = new Map<string, number>()
  const work = new Map<string, number>()
  let all = 0
  for (const { helper, steps, prompts } of conversations) {
    const recent = steps.filter(({ at }) => at >= since)
    all += recent.length
    if (helper) {
      for (const { model } of recent) add(work, familyOf(model))
      continue
    }
    // Some tools repeat the prompt with every step, and a session with few prompts is often a script.
    const typed = prompts.filter(({ at, text }, i) => at >= since && text !== prompts[i - 1]?.text)
    if (typed.length < CONVERSATION) continue
    let i = 0
    for (const { at } of typed) {
      while (i < recent.length && recent[i]!.at < at) i++
      if (i < recent.length) add(answers, familyOf(recent[i]!.model))
    }
  }
  const done = sum(work.values())
  const [talk, prompts] = ranked(answers)[0] ?? ['', 0]
  const workers = ranked(work).filter(([name, steps]) => name !== OTHERS && steps >= done / 5).slice(0, 2).map(([name]) => name)
  const clear = done > all / 2 && prompts > sum(answers.values()) / 2 && talk !== OTHERS && workers.length > 0 && !workers.includes(talk)
  return clear ? { talk, work: workers.join(' and ') } : undefined
}

/// The most used models keep their name. The others are put together by family, and what is still small as Others.
function bandsOf(totals: Map<string, number>): (model: string) => string {
  const models = ranked(totals).map(([name]) => name).filter(name => name !== OTHERS)
  const top = models.slice(0, BANDS)
  const families = new Map<string, number>()
  const key = (model: string) => familyOf(model).toLowerCase()
  for (const model of models.slice(BANDS)) add(families, key(model), totals.get(model)!)
  const bands = new Map(top.map(model => [model, model]))
  for (const [family] of ranked(families).slice(0, BANDS)) {
    const members = models.slice(BANDS).filter(model => key(model) === family)
    const label = top.some(model => key(model) === family) ? `Other ${familyOf(members[0]!)}` : familyOf(members[0]!)
    for (const model of members) bands.set(model, members.length === 1 ? model : label)
  }
  return model => bands.get(model) ?? OTHERS
}

/// Steps per model for each week, or for several weeks together in a long history. Counted back from the last day so
/// that the newest point is a full one. A stretch without work says nothing about models and is left out.
function weeksOf(dates: string[], models: Map<string, number>[]): RecapData['weeks'] {
  const totals = new Map<string, number>()
  for (const day of models) for (const [name, steps] of day) add(totals, name, steps)
  const bandOf = bandsOf(totals)
  const weeks: RecapData['weeks'] = []
  const length = 7 * Math.ceil(dates.length / 7 / POINTS)
  for (let end = dates.length; end > 0; end -= length) {
    const start = Math.max(0, end - length)
    const week = new Map<string, number>()
    for (const day of models.slice(start, end)) for (const [name, steps] of day) add(week, bandOf(name), steps)
    if (week.size > 0) weeks.unshift([dates[start]!, Object.fromEntries(week)])
  }
  return weeks
}

/// The first day from which no tool's work is missing. Before it, months cannot be compared. A tool that was only
/// tried shows nothing about that, so undefined when there are no others.
function completeFrom(days: RecapDay[]): string | undefined {
  const used = FORGETFUL.map(id => days.filter(({ providers }) => (providers[id]?.calls ?? 0) > 0).map(({ date }) => date).sort()).filter(dates => dates.length > 0)
  if (used.length === 0) return ''
  const starts = used.map(dates => dates.find((_, i) => i + ENOUGH <= dates.length && spanOf(dates.slice(i, i + ENOUGH)) <= MONTH))
  return starts.filter(start => start !== undefined).sort().at(-1)
}

function toolsOf(days: RecapDay[]): RecapData['facts']['tools'] {
  const used = new Map<string, number>()
  const main: Record<string, string> = {}
  const from = completeFrom(days)
  for (const day of days) {
    const tools = Object.entries(day.providers).filter(([id, { calls }]) => calls > 0 && !AGGREGATE_ONLY_PROVIDERS.has(id))
    for (const [id] of tools) add(used, id)
    const [most] = tools.sort((a, b) => b[1].calls - a[1].calls)
    if (most && from !== undefined && day.date >= from) main[day.date] = most[0]
  }
  return { n: used.size, top: ranked(used).map(([id, n]) => [id, providerDisplayName(id), n]), main }
}

/**
 * Everything the recap page shows about one person. Days, models, tools and edits come from the saved daily totals,
 * which outlive the session files; the rest can only be counted in sessions that still exist.
 * Null when there was no usage.
 */
export function buildRecap(days: RecapDay[], projects: ProjectSummary[], period: RecapPeriod, now = new Date()): RecapData | null {
  const dates = recapDates(days, period, now)
  if (dates.length === 0) return null
  const inRecap = new Set(dates)
  const entries = new Map(days.filter(day => inRecap.has(day.date)).map(day => [day.date, day]))
  const steps = dates.map(date => entries.get(date)?.calls ?? 0)
  const models = dates.map(date => modelsOf(entries.get(date)))
  const total = sum(steps)
  const last = dates.at(-1)!

  const lastOff = steps.lastIndexOf(0)
  const streak = steps.length - 1 - lastOff
  const isCurrent = last >= toDateString(daysBefore(now, 1))

  const totals = new Map<string, number>()
  for (const day of models) for (const [name, n] of day) if (name !== OTHERS) add(totals, name, n)
  const model = ranked(totals)[0]?.[0] ?? ''

  const { conversations, hours, hoursOfDay, commands } = readSessions(projects, inRecap)
  const everyone = [...conversations.values()]
  const helpers = mostHelpers(everyone.filter(({ helper }) => helper))
  const roundDays = [...hoursOfDay].filter(([, seen]) => seen.size === 24).map(([date]) => date).sort()
  const word = longestWord(conversations)

  const merged = new Map<string, number>()
  for (const { mergedAt } of buildPrAttribution(mergeProjectSplits(projects)).rows) {
    const date = mergedAt && toDateString(new Date(mergedAt))
    if (date && inRecap.has(date)) add(merged, date)
  }
  const [bestMerge] = ranked(merged)
  const isWeekend = (date: string) => [0, 6].includes(new Date(date).getUTCDay())

  return {
    days: dates.map((date, i) => [date, steps[i]!, ranked(models[i]!)[0]?.[0] ?? '']),
    weeks: weeksOf(dates, models),
    merges: [...merged].sort(([a], [b]) => a.localeCompare(b)),
    hours,
    roundDays,
    helperDay: helpers.date,
    facts: {
      year: Number(last.slice(0, 4)),
      span: dates.length,
      days: steps.filter(Boolean).length,
      streak,
      helpers: helpers.n,
      merged: sum(merged.values()),
      bestMerge: bestMerge ? { date: bestMerge[0], n: bestMerge[1] } : null,
      commands,
      round: roundDays.length,
      weekend: sum(steps.filter((_, i) => isWeekend(dates[i]!))) / total,
      oneWord: word?.steps ?? 0,
      ...(word ? { word } : {}),
      tools: toolsOf([...entries.values()]),
      peak: hours.some(Boolean) ? hours.indexOf(Math.max(...hours)) : -1,
      edits: sum([...entries.values()].map(day => day.editTurns)),
      firstTime: sum([...entries.values()].map(day => day.oneShotTurns)),
      model,
      modelDays: models.filter(day => day.has(model)).length,
      boss: bossOf(everyone, daysBefore(new Date(`${last}T00:00`), MONTH - 1).getTime()),
      ...(isCurrent && lastOff >= 0 && streak >= 7 ? { lastOff: dates[lastOff]! } : {}),
    },
  }
}

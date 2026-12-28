// Only these report fields may cross the sync boundary. Never serialize parser objects.
export const advanced = [
  'usage',
  'sessions',
  'models',
  'tools',
  'tasks',
  'projects',
  'branches',
  'pulls',
  'results',
  'optimize',
] as const
export const categories = [
  ...advanced,
  'hours',
  'quality',
  'prompts',
  'replies',
  'actions',
  'observations',
  'delivery',
  'git',
  'archive',
  'accounts',
  'stories',
] as const
export const presets = { essential: ['usage'], advanced, complete: categories } as const
export type Message = { continued?: boolean; role: 'user' | 'assistant'; at: string; text: string }
export type Conversation = { messages: Message[]; next?: number; truncated?: boolean }
export type Slice = Metrics & { category?: string; branch?: string; prs?: string[]; models?: Record<string, number> }
export type Category = (typeof categories)[number]
export type Policy = { enabled: boolean; paused?: boolean; categories: Category[] }
export type Metrics = {
  cost: number
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  savingsUSD: number
}
export const qualityFields = [
  'totalTurns',
  'editTurns',
  'oneShotTurns',
  'retries',
  'selfCorrections',
  'editCost',
  'promptCost',
  'delegations',
  'plans',
  'toolCalls',
  'fast',
] as const
export type Quality = Record<(typeof qualityFields)[number], number>
export function quality(raw: Partial<Quality> = {}): Quality {
  return Object.fromEntries(qualityFields.map((k) => [k, numbers({ cost: raw[k] }).cost])) as Quality
}
export type Action = { group: 'command' | 'skill' | 'server' | 'helper'; name: string; count: number; cost: number }
export type Fact = Metrics & { quality?: Quality; model?: string; task?: string; hour?: number }
export const observationKeys = ['observations', 'sessions', 'models', 'quality', 'tasks', 'tools'] as const
export const hasObservations = (keys: readonly Category[]) => observationKeys.every((k) => keys.includes(k))
export type PromptMeasure = [model: string, task: string, cost: number | null, estimated: number]
export type EditMeasure = [
  model: string,
  task: string,
  cost: number,
  known: boolean,
  retries: number,
  input: number,
  output: number,
  read: number,
  write: number,
]
export const storyKeys = ['stories', 'hours', 'sessions', 'models', 'actions'] as const
export const hasStories = (keys: Category[]) => storyKeys.every((k) => keys.includes(k))
export type Story = { steps: [number, string, string?][]; prompts: [number, boolean, boolean][] }
export type RecordRow = Metrics & {
  kind: Category
  name: string
  start?: string
  end?: string
  tool?: string
  project?: string
  projectKey?: string
  account?: string
  story?: Story
  analysis?: import('./analysis.js').Analysis
  commitKeys?: string[]
  checked?: string
  models?: string[]
  segments?: Slice[]
  turns?: number
  delivery?: {
    openedAt?: string
    mergedAt?: string
    followUpRounds?: number
    followUpPushes: number
    reviewCostUSD: number
    oneShot?: boolean
  }
  helpers?: [string, number][]
  promptsMeasured?: PromptMeasure[]
  editsMeasured?: EditMeasure[]
  actions?: Action[]
  facts?: Fact[]
  carried?: true
  localId?: string
  estimated?: number
  quality?: Quality
  tasks?: Record<string, Quality>
}
export type Day = { date: string; rows: RecordRow[] }
export type Snapshot = { started?: number; fullSaved?: number; saved: number; categories: Category[]; days: Day[] }
export type Connection = Policy & {
  id: string
  name: string
  direction: 'send' | 'receive'
  fullSaved?: number
  saved?: number
  available?: Category[]
  error?: string
}
export type Report = { id: string; name: string; local: boolean; error?: string } & Snapshot
export const metrics = ['cost', 'calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'savingsUSD'] as const
export function numbers(source: Partial<Metrics>): Metrics {
  const values = {} as Metrics
  for (const key of metrics) {
    const n = source[key] ?? 0
    if (!Number.isFinite(n) || n < 0) throw new Error('Invalid sync measurement')
    values[key] = n
  }
  return values
}
export function add(target: Metrics, source: Metrics) {
  for (const key of metrics) target[key] += source[key]
}
export function select(input: unknown): Category[] {
  if (!Array.isArray(input) || input.some((k) => !categories.includes(k))) throw new Error('Invalid sync category')
  return categories.filter((k) => input.includes(k))
}

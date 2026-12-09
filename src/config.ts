import { readFile, writeFile, mkdir, open, rename, rm, stat } from 'fs/promises'
import { constants } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { randomBytes } from 'crypto'
import { PLAN_PROVIDERS } from './plans.js'

export type PlanId = 'claude-pro' | 'claude-max' | 'claude-max-5x' | 'cursor-pro' | 'supergrok' | 'supergrok-heavy' | 'copilot-pro' | 'copilot-pro-plus' | 'copilot-max' | 'google-ai-pro' | 'google-ai-ultra-5x' | 'google-ai-ultra-20x' | 'custom' | 'none'
export type PlanProvider = 'claude' | 'codex' | 'cursor' | 'grok' | 'copilot' | 'antigravity' | 'all'

export type Plan = {
  id: PlanId
  monthlyUsd: number
  // Copilot plans budget in AI credits. monthlyUsd stays as credits × $0.01 so
  // isActivePlan and add-only JSON keep working. Absent on USD plans.
  monthlyCredits?: number
  provider: PlanProvider
  resetDay?: number
  setAt: string
}

/** Names one plan line: an account's plan (`account` is the account marker, absent for a provider with no accounts),
 *  or a typed plan line by its id. Amounts are whole minor units (cents). */
export type LineKey = { provider: string; account?: string; plan?: string; typedPlan?: string }

/** A monthly price typed for one line. */
export type AccountPrice = LineKey & { cents: number; currency: string; from: string; typedAt: string }

/** A list price typed for one line; shown beside what is paid, never counted. */
export type TypedListPrice = LineKey & { cents: number; currency: string; typedAt: string }

/** One line is paid for by the purchase of another line. */
export type AccountLink = { line: LineKey; in: LineKey }

/** A typed last day for one account's plan. */
export type PlanEnd = LineKey & { plan: string; end: string }

/** A usage budget (API or provider credits), never a seat. Neither `account`, `org` nor `ownerLabel` means the person as a whole;
 *  `ownerLabel` names an account or organisation the tool has never seen. `worth` is set for a named credit, absent when `unit` is a currency. */
export type UsageBudget = { id: string; provider: string; account?: string; org?: string; ownerLabel?: string; ownerKind?: 'account' | 'organisation'; amountCents: number; unit: string; worth?: { micros: number; currency: string }; renews: 'monthly' | 'once'; from: string; end?: string; typedAt: string }

/** A plan line for seats the tool has never seen. */
export type TypedPlan = { id: string; provider: string; label: string; plan: string; cents: number; currency: string; count: number; from: string; end?: string; typedAt: string }

export type PlanConfig = Omit<Plan, 'provider' | 'setAt'> & Partial<Pick<Plan, 'provider' | 'setAt'>>
export type PlanConfigMap = Partial<Record<PlanProvider, PlanConfig>>
export type PlanMap = Partial<Record<PlanProvider, Plan>>

export type CodeburnConfig = {
  currency?: {
    code: string
    symbol?: string
  }
  plan?: Plan
  plans?: PlanConfigMap
  // Typed with `codeburn plans price`; never overwritten by a list price.
  accountPrices?: AccountPrice[]
  // Set with `codeburn plans list-price`; never counted.
  listPrices?: TypedListPrice[]
  // Set with `codeburn plans include`.
  includedIn?: AccountLink[]
  // Set with `codeburn plans end`.
  planEnds?: PlanEnd[]
  // Set with `codeburn plans budget`; never added to what the person pays.
  usageBudgets?: UsageBudget[]
  // Set with `codeburn plans add`.
  typedPlans?: TypedPlan[]
  modelAliases?: Record<string, string>
  // Rates are stored as USD per 1,000,000 tokens; models.ts converts them to per-token ModelCosts.
  priceOverrides?: Record<string, { input: number; output: number; cacheRead?: number; cacheCreation?: number }>
  discounts?: Record<string, number>
  // Extra Claude config directories to aggregate usage across (e.g. work /
  // personal accounts). Honored by getClaudeConfigDirs() below the
  // CLAUDE_CONFIG_DIRS/CLAUDE_CONFIG_DIR env vars. Lets the macOS menubar (a
  // GUI app that doesn't inherit the user's shell env) configure multi-account
  // aggregation without injecting env into every spawned subprocess.
  claudeConfigDirs?: string[]
  // Folder (resolved path) -> the name `codeburn quota` shows for that account.
  claudeConfigLabels?: Record<string, string>
  // Map raw local-model names (e.g. "llama3.1:8b") to the paid model we would
  // price the call against (e.g. "gpt-4o"). The local call still costs $0; we
  // track what the same tokens would have cost on the baseline so the dashboard
  // can show "saved $X by running locally". Distinct from modelAliases which
  // rewrites actual spend.
  localModelSavings?: Record<string, string>
  // Model ids whose $0 cost is correct because they are billed as a
  // subscription / flat-rate product, not missing LiteLLM rows. Distinct from
  // modelAliases (which invent per-token spend) and localModelSavings
  // (counterfactual local baseline). See `codeburn model-flat-rate`.
  flatRateModels?: string[]
  // Opt-outs from the built-in flat-rate classifier. `model-flat-rate --remove`
  // on a built-in SKU records the id here so a false positive can warn again
  // without waiting for a release.
  flatRateModelsRemoved?: string[]
  // Spend budgets are stored in the configured display currency, not USD.
  budget?: {
    daily?: number
    weekly?: number
    monthly?: number
  }
  // Absolute directory prefixes whose Claude Code sessions are routed through a
  // subscription-backed LLM proxy (e.g. GitHub Copilot via ANTHROPIC_BASE_URL;
  // tools like claude-code-over-github-copilot / claudegate). The JSONL records
  // the underlying model name and no endpoint, so codeburn cannot auto-detect
  // proxying — the user declares it here, scoped by the project's canonical cwd.
  // Matching projects keep their full API-rate `totalCostUSD` (the billable /
  // would-be figure is never destroyed) but expose `totalProxiedCostUSD` so the
  // report can show what was subscription-covered and the net out-of-pocket.
  // Matched against the canonical project path: prefix on a path-segment
  // boundary, case-insensitive, trailing-slash and backslash tolerant.
  proxyPaths?: string[]
  // Folder -> repository origin key (`codeburn project link`): the folder and
  // everything under it join that repository's project row.
  projectLinks?: Record<string, string>
  // Vercel AI Gateway rows are DAILY AGGREGATES per model with no request id,
  // timestamp or attribution (see src/providers/vercel-gateway.ts), so they
  // cannot be matched against the local tools that were pointed at the gateway
  // (Claude Code via ANTHROPIC_BASE_URL, Codex, OpenCode, Cline/Kilo,
  // Cursor) — counting both double counts the same spend. Gateway rows are
  // therefore always shown as their own labelled row but kept OUT of every
  // headline total unless this is true. Read-side only: the daily cache always
  // seals the gateway slice, so flipping this re-includes sealed days without
  // re-fetching anything.
  includeGatewayInTotals?: boolean
  // false stops the automatic download of the Cursor account's own usage
  // export (src/cursor-sync.ts). `codeburn import cursor --sync` still works.
  cursorSync?: boolean
}

// Read synchronously by the aggregator on every period build, so it is set
// once per process from config.json (the `preAction` hook), the same way
// models.ts holds the pricing config.
let includeGatewayInTotals = false

export function setIncludeGatewayInTotals(value: boolean): void {
  includeGatewayInTotals = value
}

export function gatewayIncludedInTotals(): boolean {
  return includeGatewayInTotals
}

export function getConfigDir(): string {
  return join(homedir(), '.config', 'codeburn')
}

function getConfigPath(): string {
  return join(getConfigDir(), 'config.json')
}

let warnedUnreadable = false

export async function readConfig(): Promise<CodeburnConfig> {
  try {
    const raw = await readFile(getConfigPath(), 'utf-8')
    return JSON.parse(raw) as CodeburnConfig
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !warnedUnreadable) {
      warnedUnreadable = true
      process.stderr.write(`codeburn: ignoring ${getConfigPath()} (${(err as Error).message}); using defaults\n`)
    }
    return {}
  }
}

export async function saveConfig(config: CodeburnConfig): Promise<void> {
  await mkdir(getConfigDir(), { recursive: true })
  const configPath = getConfigPath()
  // The caller's config came from readConfig, which falls back to {} on an
  // unreadable file; writing it would erase every setting the file still holds.
  let existing: string | undefined
  try {
    existing = await readFile(configPath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(`codeburn: cannot read ${configPath} (${(err as Error).message}); nothing saved\n`)
      process.exit(1)
    }
  }
  if (existing !== undefined) {
    try {
      JSON.parse(existing)
    } catch {
      const moved = `${configPath}.corrupt-${Date.now()}`
      await rename(configPath, moved)
      process.stderr.write(`codeburn: ${configPath} is not valid JSON; moved it to ${moved} and saved nothing. Fix it, move it back and run the command again.\n`)
      process.exit(1)
    }
  }
  // Randomize the temp path so two simultaneous saveConfig calls (from
  // overlapping menubar + CLI runs, for example) do not race on the same
  // staging file. The previous fixed `.tmp` suffix could leave one
  // process reading partial bytes the other was mid-writing.
  const tmpPath = `${configPath}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(tmpPath, JSON.stringify(config, null, 2) + '\n', 'utf-8')
  // Windows refuses a rename over a file another run has open at that instant, so it is tried again there.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmpPath, configPath)
      return
    } catch (error) {
      const refused = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')
      if (!refused || attempt >= 5) {
        await rm(tmpPath, { force: true }).catch(() => {})
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt))
    }
  }
}

export async function readPlan(): Promise<Plan | undefined> {
  const plans = await readPlans()
  for (const provider of PLAN_PROVIDERS) {
    const plan = plans[provider]
    if (plan) return plan
  }
  return undefined
}

function planFromConfig(provider: PlanProvider, plan: PlanConfig | undefined): Plan | undefined {
  if (!plan) return undefined
  return {
    ...plan,
    provider,
    setAt: plan.setAt ?? '',
  }
}

function normalizePlans(config: CodeburnConfig): PlanMap {
  const plans: PlanMap = {}

  if (config.plans && Object.keys(config.plans).length > 0) {
    for (const provider of PLAN_PROVIDERS) {
      const plan = planFromConfig(provider, config.plans[provider])
      if (plan) plans[provider] = plan
    }
    if (plans.all && PLAN_PROVIDERS.some(provider => provider !== 'all' && plans[provider])) {
      delete plans.all
    }
    return plans
  }

  if (config.plan) {
    plans[config.plan.provider] = config.plan
  }

  return plans
}

export async function readPlans(): Promise<PlanMap> {
  return normalizePlans(await readConfig())
}

export async function savePlan(plan: Plan): Promise<void> {
  await updateConfig(config => {
    const plans = normalizePlans(config)
    if (plan.provider === 'all') {
      config.plans = { all: plan }
    } else {
      delete plans.all
      plans[plan.provider] = plan
      config.plans = plans
    }
    delete config.plan
  })
}

export async function clearPlan(provider?: PlanProvider): Promise<void> {
  await updateConfig(config => {
    if (provider) {
      const plans = normalizePlans(config)
      delete plans[provider]
      if (Object.keys(plans).length > 0) {
        config.plans = plans
      } else {
        delete config.plans
      }
      delete config.plan
      return
    }

    delete config.plan
    delete config.plans
  })
}

// On macOS, O_EXLOCK takes the same flock(LOCK_EX) on `.config.lock` that the desktop app takes; Node names no constant for it.
const O_EXLOCK_DARWIN = 0x20

async function withConfigLock<T>(body: () => Promise<T>): Promise<T> {
  await mkdir(getConfigDir(), { recursive: true })
  const path = join(getConfigDir(), '.config.lock')
  if (process.platform === 'darwin') {
    const started = Date.now()
    let handle
    // Non-blocking, so a holder that never lets go stops this after 10 seconds instead of forever.
    while (!(handle = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK_DARWIN, 0o600).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EAGAIN' && err.code !== 'EWOULDBLOCK') throw err
      return undefined
    }))) {
      if (Date.now() - started >= 10_000) throw new Error(`Another CodeBurn program is holding the settings (${path}). Nothing was saved; try again when it is done.`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    try {
      return await body()
    } finally {
      await handle.close()
    }
  }
  if (process.platform === 'win32') {
    // The Windows app's convention: a create-new lock file, removed on release, abandoned after 30 s.
    for (let attempt = 0; attempt < 50; attempt++) {
      const handle = await open(path, 'wx').catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err
        return undefined
      })
      if (handle) {
        try {
          return await body()
        } finally {
          await handle.close()
          await rm(path, { force: true })
        }
      }
      const age = await stat(path).then(s => Date.now() - s.mtimeMs, () => 0)
      if (age > 30_000) await rm(path, { force: true }).catch(() => {})
      else await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error(`${path} is held by another process; nothing was saved.`)
  }
  // ponytail: Node's standard library has no flock on Linux, so these writes are unlocked there; take the lock when a flock binding is allowed.
  return body()
}

/** Reads, changes and writes config.json under the config lock the desktop apps take; the file is replaced in one rename. */
export async function updateConfig(change: (config: CodeburnConfig) => void): Promise<void> {
  await withConfigLock(async () => {
    const config = await readConfig()
    change(config)
    await saveConfig(config)
  })
}

export function getConfigFilePath(): string {
  return getConfigPath()
}

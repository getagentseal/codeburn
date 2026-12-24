/** What a page of `codeburn web` may ask the server for, by the name of the bridge method. */

/** Numbers. Everybody who can open the page gets these. */
export const OPEN_CALLS = [
  'getQuota', 'getOverview', 'getPlans', 'getActReport', 'getModels', 'getSessions', 'getSessionsContributions', 'getSessionParts',
  'getCompareModels', 'getCompare', 'getPeriodCompare', 'getPeriodCompareSessions', 'getCompareCohortModels', 'getCompareCohort',
  'getSavedYield', 'getSavedLines', 'getResults', 'getBreakdown', 'getSpendFlow', 'getBranchSpend', 'getOptimizeReport', 'getOptimizeSnapshot',
  'getDevices', 'getProjectFilter', 'getUnfilteredProjects', 'getLanguage',
] as const

/** Only with the key: whatever was written in a session, whatever changes something, and what only the settings show. */
export const KEY_CALLS = [
  'getSessionWhy', 'getContext', 'getYield', 'stopYield', 'getLines', 'stopLines',
  'getShareStatus', 'shareStart', 'shareStop', 'shareAnswer', 'getDevicesScan', 'pair', 'removeDevice', 'getIdentity',
  'getAliases', 'addAlias', 'removeAlias', 'getPriceOverrides', 'setPriceOverride', 'removePriceOverride', 'getAudit', 'getProxyPaths',
  'setProjectFilter', 'setCurrency', 'resetCurrency', 'setPlan', 'resetPlan', 'setLanguage', 'getCursorSync', 'setCursorSync', 'cliStatus',
  'pluginList', 'pluginInfo', 'pluginAdd', 'pluginRemove', 'pluginVerify', 'syncAutoStatus', 'syncAutoEnable', 'syncAutoDisable',
] as const

export type WebCall = typeof OPEN_CALLS[number] | typeof KEY_CALLS[number]

export const KEY_HEADER = 'x-codeburn-key'
/** The kind of the refusal of a key from an earlier run. A login in front of the server answers 401 as well. */
export const OLD_KEY = 'old-key'

/** What the server writes into the page. */
export type Boot = {
  version: string
  platform: string
  arch: string
  /** The days and the tool the command was started with. Null opens Today. */
  start: { period: string; range: { from: string; to: string } | null; provider: string } | null
}

/** The answer to who asks. `key` comes in place of the code for one use. */
export type Access = {
  access: 'full' | 'read'
  key?: string
  /** The projects the command was limited to. Without the key nothing is said of the ones left out. */
  scope: { project: string[]; exclude: string[] }
  /** Another home folder or other projects have saved views of their own. */
  id: string
}

export type Envelope = { ok: true; value: unknown } | { ok: false; error: { kind: string; message: string; cold?: true; stage?: string } }
/** Lines of JSON: progress while the answer is made, the answer last. */
export type Line = { progress: unknown } | Envelope

/** What takes the room in a conversation. `window` is unknown for some models. */
export type Context = {
  used: number | null
  window: number | null
  compactions: number
  parts: Array<{ id: ContextPart; count: number; now: number; all: number }>
}
export type ContextPart = 'results' | 'calls' | 'replies' | 'prompts' | 'added' | 'summary'

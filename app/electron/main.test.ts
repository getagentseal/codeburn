// @vitest-environment node
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'

// Stub electron so importing main.ts does not require an Electron runtime.
vi.mock('electron', () => ({
  app: { name: 'CodeBurn', whenReady: () => Promise.resolve(), on: () => {}, quit: () => {} },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: () => {} },
  Menu: { buildFromTemplate: (template: unknown) => template, setApplicationMenu: () => {} },
  shell: { openExternal: vi.fn() },
}))

import { createApplicationMenuTemplate, createBeforeQuitHandler, createBridgeHandlers, createQuitPath, externalUrlToOpen, handOffUpdate, readProjectFilter, writeProjectFilter } from './main'
import { createAutoUpdateChecker, type Updater } from './auto-update'
import { CliError, Superseded } from './cli'
import { FORWARDED_METHODS } from '../renderer/vscode/channels'
import { Telemetry } from './telemetry'

function fakeSpawn(result: unknown = { current: { cost: 12.34 } }) {
  const calls: string[][] = []
  const spawnCli = vi.fn(async (args: string[]) => {
    calls.push(args)
    return result
  })
  const spawnCliAction = vi.fn(async (args: string[]) => {
    calls.push(args)
    return { ok: true, stdout: 'updated', stderr: '', code: 0 }
  })
  return { spawnCli, spawnCliAction, calls }
}

// Every codeburn:* channel with a representative arg tuple → the exact argv it
// must spawn. cliStatus is the one channel that resolves without spawning.
const CHANNELS = [
  'codeburn:getOverview',
  'codeburn:getOptimizeSnapshot',
  'codeburn:getBreakdown',
  'codeburn:powerStatus',
  'codeburn:getTimeline',
  'codeburn:getHistory',
  'codeburn:getQuota',
  'codeburn:watchLimits',
  'codeburn:startRecap',
  'codeburn:getNews',
  'codeburn:getLimitHistory',
  'codeburn:getPlans',
  'codeburn:getActReport',
  'codeburn:getModels',
  'codeburn:getSessions',
  'codeburn:getSessionsContributions',
  'codeburn:getSessionParts',
  'codeburn:getSessionWhy',
  'codeburn:getCompareModels',
  'codeburn:getCompare',
  'codeburn:getPeriodCompare',
  'codeburn:getPeriodCompareSessions',
  'codeburn:getCompareCohortModels',
  'codeburn:getCompareCohort',
  'codeburn:getYield',
  'codeburn:stopYield',
  'codeburn:getSavedYield',
  'codeburn:getLines',
  'codeburn:stopLines',
  'codeburn:getSavedLines',
  'codeburn:getResults',
  'codeburn:getSpendFlow',
  'codeburn:getBranchSpend',
  'codeburn:getOptimizeReport',
  'codeburn:deviceSync',
  'codeburn:getDevices',
  'codeburn:getDevicesScan',
  'codeburn:getShareStatus',
  'codeburn:getIdentity',
  'codeburn:getAliases',
  'codeburn:getProxyPaths',
  'codeburn:getAudit',
  'codeburn:getPriceOverrides',
  'codeburn:getProjectFilter',
  'codeburn:setProjectFilter',
  'codeburn:getUnfilteredProjects',
  'codeburn:setTransientProject',
  'codeburn:setSelection',
  'codeburn:getLanguage',
  'codeburn:setLanguage',
  'codeburn:getCursorSync',
  'codeburn:setCursorSync',
  'codeburn:setCurrency',
  'codeburn:resetCurrency',
  'codeburn:addAlias',
  'codeburn:removeAlias',
  'codeburn:setPriceOverride',
  'codeburn:removePriceOverride',
  'codeburn:removeDevice',
  'codeburn:setPlan',
  'codeburn:resetPlan',
  'codeburn:exportData',
  'codeburn:cliStatus',
  'codeburn:telemetryStatus',
  'codeburn:telemetrySetEnabled',
  'codeburn:telemetryOnboarded',
  'codeburn:telemetryTrack',
  'codeburn:getUpdateStatus',
  'codeburn:downloadUpdate',
  'codeburn:installUpdate',
  'codeburn:companionUpdateStatus',
  'codeburn:updateCompanions',
  'codeburn:companionStatus',
  'codeburn:companionInstall',
  'codeburn:companionOpen',
  'codeburn:companionQuit',
  'codeburn:companionUninstall',
  'codeburn:companionSetDock',
  'codeburn:trayPrefs',
  'codeburn:setTrayAppPref',
  'codeburn:setTrayDockPref',
  'codeburn:setLaunchAtLogin',
  'codeburn:macMenubarStatus',
  'codeburn:macMenubarInstall',
  'codeburn:macMenubarOpen',
  'codeburn:macMenubarSetDock',
  'codeburn:macMenubarQuit',
  'codeburn:macMenubarSettings',
  'codeburn:macMenubarUninstall',
  'codeburn:pluginList',
  'codeburn:pluginInfo',
  'codeburn:pluginAdd',
  'codeburn:pluginRemove',
  'codeburn:pluginVerify',
  'codeburn:syncAutoStatus',
  'codeburn:syncAutoEnable',
  'codeburn:syncAutoDisable',
] as const

const ARGV_CASES: Array<{ channel: string; args: unknown[]; argv: string[] }> = [
  { channel: 'codeburn:getOverview', args: ['30days', 'claude'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--provider', 'claude'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'all'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests'] },
  { channel: 'codeburn:getTimeline', args: ['30days', 'claude'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-optimize', '--provider', 'claude'] },
  { channel: 'codeburn:getPlans', args: ['week'], argv: ['status', '--format', 'json', '--period', 'week'] },
  { channel: 'codeburn:getActReport', args: [], argv: ['act', 'report', '--json'] },
  { channel: 'codeburn:getModels', args: ['week', 'claude', true], argv: ['models', '--format', 'json', '--period', 'week', '--min-cost', '0', '--provider', 'claude', '--by-task'] },
  { channel: 'codeburn:getModels', args: ['week', 'all', false], argv: ['models', '--format', 'json', '--period', 'week', '--min-cost', '0'] },
  { channel: 'codeburn:getSessions', args: ['week', 'all'], argv: ['sessions', '--format', 'json', '--period', 'week'] },
  { channel: 'codeburn:getSessions', args: ['30days', 'claude', { from: '2026-07-01', to: '2026-07-11' }], argv: ['sessions', '--format', 'json', '--period', '30days', '--provider', 'claude', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getSessionsContributions', args: ['week', 'all'], argv: ['sessions', '--format', 'json', '--contributions', '--period', 'week', '--part', '0/8'] },
  { channel: 'codeburn:getSessionsContributions', args: ['30days', 'claude', { from: '2026-07-01', to: '2026-07-11' }], argv: ['sessions', '--format', 'json', '--contributions', '--period', '30days', '--provider', 'claude', '--from', '2026-07-01', '--to', '2026-07-11', '--part', '0/8'] },
  { channel: 'codeburn:getSessionParts', args: ['7f3c2a91-4be0', 'week', 'claude'], argv: ['sessions', '--format', 'json', '--contributions', '--id', '7f3c2a91-4be0', '--period', 'week', '--provider', 'claude'] },
  { channel: 'codeburn:getSessionParts', args: ['7f3c2a91-4be0', '30days', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['sessions', '--format', 'json', '--contributions', '--id', '7f3c2a91-4be0', '--period', '30days', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getSessionWhy', args: ['7f3c2a91-4be0'], argv: ['sessions', '--id', '7f3c2a91-4be0', '--why', '--format', 'json'] },
  { channel: 'codeburn:getCompareModels', args: ['month', 'codex'], argv: ['compare', '--format', 'json', '--period', 'month', '--provider', 'codex'] },
  { channel: 'codeburn:getCompareModels', args: ['month', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['compare', '--format', 'json', '--period', 'month', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getCompare', args: ['month', 'all', 'model-a', 'model-b', { from: '2026-07-01', to: '2026-07-11' }], argv: ['compare', '--format', 'json', '--period', 'month', '--model-a', 'model-a', '--model-b', 'model-b', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getCompare', args: ['month', 'all', 'model-a', 'model-b'], argv: ['compare', '--format', 'json', '--period', 'month', '--model-a', 'model-a', '--model-b', 'model-b'] },
  { channel: 'codeburn:getPeriodCompare', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'claude'], argv: ['compare-periods', '--format', 'json', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--provider', 'claude'] },
  { channel: 'codeburn:getPeriodCompare', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'all'], argv: ['compare-periods', '--format', 'json', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14'] },
  { channel: 'codeburn:getPeriodCompareSessions', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'all', 'project', '/work/app'], argv: ['compare-periods', '--format', 'sessions', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--dimension', 'project', '--key', '/work/app'] },
  // Claude sanitizes project paths to dash-leading slugs; the key rides in the
  // VALUE position of --key, so a dash-leading key must survive validation.
  { channel: 'codeburn:getPeriodCompareSessions', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'all', 'project', '-work-pricing'], argv: ['compare-periods', '--format', 'sessions', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--dimension', 'project', '--key', '-work-pricing'] },
  { channel: 'codeburn:getPeriodCompareSessions', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'all', 'branch', 'feat/pay /work/app'], argv: ['compare-periods', '--format', 'sessions', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--dimension', 'branch', '--key', 'feat/pay /work/app'] },
  { channel: 'codeburn:getCompareCohortModels', args: ['month', 'claude', { from: '2026-07-01', to: '2026-07-11' }], argv: ['compare', '--format', 'cohort-json', '--period', 'month', '--provider', 'claude', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getCompareCohort', args: ['month', 'all', 'model-a', 'model-b'], argv: ['compare', '--format', 'cohort-json', '--period', 'month', '--model-a', 'model-a', '--model-b', 'model-b'] },
  { channel: 'codeburn:getCompareCohort', args: ['month', 'all', 'model-a', 'model-b', undefined, ['/Users/gone/alpha', '-Users-gone-alpha'], 'coding'], argv: ['compare', '--format', 'cohort-json', '--period', 'month', '--model-a', 'model-a', '--model-b', 'model-b', '--project-id=/Users/gone/alpha', '--project-id=-Users-gone-alpha', '--category', 'coding'] },
  { channel: 'codeburn:getLines', args: [], argv: ['lines', '--format', 'json'] },
  // One Claude account comes after the background flag, which is no argument of the command.
  { channel: 'codeburn:getSessions', args: ['week', 'all', undefined, true, 'claude-config:abc123'], argv: ['sessions', '--format', 'json', '--period', 'week', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getSessionsContributions', args: ['week', 'all', undefined, false, 'claude-config:abc123'], argv: ['sessions', '--format', 'json', '--contributions', '--period', 'week', '--claude-config-source', 'claude-config:abc123', '--part', '0/8'] },
  { channel: 'codeburn:getSessionParts', args: ['abc', 'week', 'all', undefined, 'claude-config:abc123'], argv: ['sessions', '--format', 'json', '--contributions', '--id', 'abc', '--period', 'week', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getCompareModels', args: ['week', 'all', undefined, false, 'claude-config:abc123'], argv: ['compare', '--format', 'json', '--period', 'week', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getCompare', args: ['week', 'all', 'model-a', 'model-b', undefined, 'claude-config:abc123'], argv: ['compare', '--format', 'json', '--period', 'week', '--model-a', 'model-a', '--model-b', 'model-b', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getPeriodCompare', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'all', false, 'claude-config:abc123'], argv: ['compare-periods', '--format', 'json', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getPeriodCompareSessions', args: [{ from: '2026-07-01', to: '2026-07-07' }, { from: '2026-07-08', to: '2026-07-14' }, 'all', 'project', '/work/app', 'claude-config:abc123'], argv: ['compare-periods', '--format', 'sessions', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--claude-config-source', 'claude-config:abc123', '--dimension', 'project', '--key', '/work/app'] },
  { channel: 'codeburn:getCompareCohortModels', args: ['week', 'all', undefined, false, 'claude-config:abc123'], argv: ['compare', '--format', 'cohort-json', '--period', 'week', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getCompareCohort', args: ['week', 'all', 'model-a', 'model-b', undefined, undefined, 'coding', false, 'claude-config:abc123'], argv: ['compare', '--format', 'cohort-json', '--period', 'week', '--model-a', 'model-a', '--model-b', 'model-b', '--claude-config-source', 'claude-config:abc123', '--category', 'coding'] },
  { channel: 'codeburn:getOptimizeReport', args: ['week', 'all', undefined, false, 'claude-config:abc123'], argv: ['optimize', '--format', 'json', '--period', 'week', '--claude-config-source', 'claude-config:abc123'] },
  { channel: 'codeburn:getYield', args: ['today', 'all'], argv: ['yield', '--format', 'json', '--period', 'today'] },
  { channel: 'codeburn:getYield', args: ['today', 'claude'], argv: ['yield', '--format', 'json', '--period', 'today', '--provider', 'claude'] },
  { channel: 'codeburn:getSpendFlow', args: ['month', 'openai'], argv: ['spend', '--format', 'flow-json', '--period', 'month', '--provider', 'openai'] },
  { channel: 'codeburn:getOptimizeReport', args: ['month', 'openai'], argv: ['optimize', '--format', 'json', '--period', 'month', '--provider', 'openai'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, 'claude-config:91dda17e8cf35193'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--claude-config-source', 'claude-config:91dda17e8cf35193'] },
  { channel: 'codeburn:getOverview', args: ['month', 'claude', { from: '2026-07-01', to: '2026-07-11' }, 'claude-desktop:980e1e488a654830'], argv: ['status', '--format', 'menubar-json', '--period', 'month', '--no-timeline', '--no-optimize', '--no-pull-requests', '--provider', 'claude', '--from', '2026-07-01', '--to', '2026-07-11', '--claude-config-source', 'claude-desktop:980e1e488a654830'] },
  // Combined scope emits --scope combined; an explicit local scope is identical
  // to the default (no flag). The CLI rejects --scope with --provider, so a
  // provider passed alongside combined is dropped (the renderer forces 'all').
  { channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, undefined, undefined, 'combined'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--scope', 'combined'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'claude', undefined, undefined, undefined, 'combined'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--scope', 'combined'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'claude', undefined, undefined, undefined, 'local'], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--provider', 'claude'] },
  // Only the Pull Requests page asks for the list (the seventh argument).
  { channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, undefined, undefined, undefined, true], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize'] },
  { channel: 'codeburn:getBreakdown', args: ['week', 'all'], argv: ['status', '--format', 'menubar-json', '--period', 'week', '--no-timeline', '--no-optimize', '--no-pull-requests', '--overview', '--breakdown'] },
  { channel: 'codeburn:getBreakdown', args: ['week', 'claude', { from: '2026-07-01', to: '2026-07-11' }, 'claude-config:abc123'], argv: ['status', '--format', 'menubar-json', '--period', 'week', '--no-timeline', '--no-optimize', '--no-pull-requests', '--overview', '--provider', 'claude', '--from', '2026-07-01', '--to', '2026-07-11', '--claude-config-source', 'claude-config:abc123', '--breakdown'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'claude', undefined, undefined, undefined, undefined, false, true], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--overview', '--provider', 'claude'] },
  { channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, undefined, undefined, 'combined', true], argv: ['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--scope', 'combined'] },
  { channel: 'codeburn:getModels', args: ['week', 'claude', true, { from: '2026-07-01', to: '2026-07-11' }], argv: ['models', '--format', 'json', '--period', 'week', '--min-cost', '0', '--provider', 'claude', '--by-task', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getYield', args: ['today', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['yield', '--format', 'json', '--period', 'today', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getSpendFlow', args: ['month', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['spend', '--format', 'flow-json', '--period', 'month', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getBranchSpend', args: ['month', 'openai'], argv: ['spend', '--format', 'branch-json', '--period', 'month', '--provider', 'openai'] },
  { channel: 'codeburn:getBranchSpend', args: ['30days', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['spend', '--format', 'branch-json', '--period', '30days', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getOptimizeReport', args: ['month', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['optimize', '--format', 'json', '--period', 'month', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:deviceSync', args: ['status'], argv: ['device-sync', 'status', 'all'] },
  { channel: 'codeburn:deviceSync', args: ['send', 'a'.repeat(64), 'usage,sessions'], argv: ['device-sync', 'send', 'a'.repeat(64), 'usage,sessions'] },
  { channel: 'codeburn:getDevices', args: ['week'], argv: ['devices', '--format', 'json', '--period', 'week'] },
  { channel: 'codeburn:getDevicesScan', args: [], argv: ['devices', 'scan', '--format', 'json'] },
  { channel: 'codeburn:getShareStatus', args: [], argv: ['share', 'status', '--format', 'json'] },
  { channel: 'codeburn:getIdentity', args: [], argv: ['identity', '--format', 'json'] },
  { channel: 'codeburn:getAliases', args: [], argv: ['model-alias', '--list', '--format', 'json'] },
  { channel: 'codeburn:getProxyPaths', args: [], argv: ['proxy-path', '--list', '--format', 'json'] },
  { channel: 'codeburn:getAudit', args: ['month', 'claude'], argv: ['audit', '--format', 'json', '--period', 'month', '--provider', 'claude'] },
  { channel: 'codeburn:getAudit', args: ['30days', 'all', { from: '2026-07-01', to: '2026-07-11' }], argv: ['audit', '--format', 'json', '--period', '30days', '--from', '2026-07-01', '--to', '2026-07-11'] },
  { channel: 'codeburn:getPriceOverrides', args: [], argv: ['price-override', '--list', '--format', 'json'] },
  { channel: 'codeburn:getUnfilteredProjects', args: [], argv: ['report', '--format', 'json', '--period', 'lifetime'] },
  { channel: 'codeburn:setPriceOverride', args: ['unpriced/test-model', { input: 0.27, output: 1.1 }], argv: ['price-override', 'unpriced/test-model', '--input', '0.27', '--output', '1.1'] },
  { channel: 'codeburn:setPriceOverride', args: ['unpriced/test-model', { input: 0.27, output: 1.1, cacheRead: 0.03, cacheCreation: 0.42 }], argv: ['price-override', 'unpriced/test-model', '--input', '0.27', '--output', '1.1', '--cache-read', '0.03', '--cache-creation', '0.42'] },
  { channel: 'codeburn:removePriceOverride', args: ['unpriced/test-model'], argv: ['price-override', '--remove', 'unpriced/test-model'] },
  { channel: 'codeburn:setCurrency', args: ['EUR'], argv: ['currency', 'EUR'] },
  { channel: 'codeburn:resetCurrency', args: [], argv: ['currency', '--reset'] },
  { channel: 'codeburn:addAlias', args: ['unknown-model', 'priced-model'], argv: ['model-alias', 'unknown-model', 'priced-model'] },
  { channel: 'codeburn:removeAlias', args: ['unknown-model'], argv: ['model-alias', '--remove', 'unknown-model'] },
  { channel: 'codeburn:removeDevice', args: ['studio-mac'], argv: ['devices', 'rm', 'studio-mac'] },
  { channel: 'codeburn:setPlan', args: ['claude-max', 'claude'], argv: ['plan', 'set', 'claude-max', '--provider', 'claude'] },
  { channel: 'codeburn:setPlan', args: ['custom', 'codex', 62.5], argv: ['plan', 'set', 'custom', '--provider', 'codex', '--monthly-usd', '62.5'] },
  { channel: 'codeburn:resetPlan', args: ['cursor'], argv: ['plan', 'reset', '--provider', 'cursor'] },
  { channel: 'codeburn:exportData', args: ['json', 'all', '/tmp/codeburn-export'], argv: ['export', '-f', 'json', '-o', '/tmp/codeburn-export', '--provider', 'all'] },
  // Plugin management
  { channel: 'codeburn:pluginList', args: [], argv: ['plugin', 'list', '--json'] },
  { channel: 'codeburn:pluginInfo', args: ['test-plugin'], argv: ['plugin', 'info', 'test-plugin', '--json'] },
  { channel: 'codeburn:pluginAdd', args: ['/path/to/plugin'], argv: ['plugin', 'add', '/path/to/plugin'] },
  { channel: 'codeburn:pluginAdd', args: ['teams'], argv: ['plugin', 'add', 'teams'] },
  { channel: 'codeburn:pluginRemove', args: ['test-plugin'], argv: ['plugin', 'remove', 'test-plugin', '--confirm'] },
  { channel: 'codeburn:pluginVerify', args: ['test-plugin'], argv: ['plugin', 'verify', 'test-plugin'] },
  // Sync auto
  { channel: 'codeburn:syncAutoStatus', args: [], argv: ['sync', 'auto', 'status', '--json'] },
  { channel: 'codeburn:syncAutoEnable', args: ['daily', false, false], argv: ['sync', 'auto', 'enable', '--cadence', 'daily'] },
  { channel: 'codeburn:syncAutoEnable', args: ['hourly', true, false], argv: ['sync', 'auto', 'enable', '--cadence', 'hourly', '--attribution'] },
  { channel: 'codeburn:syncAutoEnable', args: ['daily', false, true], argv: ['sync', 'auto', 'enable', '--cadence', 'daily', '--accept'] },
  { channel: 'codeburn:syncAutoEnable', args: ['hourly', true, true], argv: ['sync', 'auto', 'enable', '--cadence', 'hourly', '--attribution', '--accept'] },
  { channel: 'codeburn:syncAutoDisable', args: [], argv: ['sync', 'auto', 'disable'] },
]

function flattenMenuItems(items: any[]): any[] {
  return items.flatMap(item => {
    const submenu = Array.isArray(item.submenu) ? flattenMenuItems(item.submenu) : []
    return [item, ...submenu]
  })
}

describe('createBridgeHandlers (channel → argv for all channels)', () => {
  const deps = (extra = {}) => ({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => null, getQuota: vi.fn(async () => []), ...extra })
  it('exposes exactly the bridge channels', () => {
    const handlers = createBridgeHandlers(deps())
    expect(Object.keys(handlers).sort()).toEqual([...CHANNELS].sort())
  })

  it.each(ARGV_CASES)('$channel with $args spawns the expected argv', async ({ channel, args, argv }) => {
    const { spawnCli, spawnCliAction, calls } = fakeSpawn(channel === 'codeburn:getSessionsContributions' ? [] : undefined)
    const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
    const res = await handlers[channel]!(...args)
    expect(calls[0]).toEqual(argv)
    expect(res).toMatchObject({ ok: true })
  })

  it('codeburn:getSessionsContributions joins its slices back into report order', async () => {
    const slices: Record<string, unknown> = {
      '0/8': [{ index: 2, row: { sessionId: 'c' } }],
      '2/8': [{ index: 0, row: { sessionId: 'a' } }, { index: 3, row: { sessionId: 'd' } }],
      '7/8': [{ index: 1, row: { sessionId: 'b' } }],
    }
    const spawnCli = vi.fn(async (args: string[]) => slices[args[args.length - 1]!] ?? [])
    const handlers = createBridgeHandlers(deps({ spawnCli }))
    const res = await handlers['codeburn:getSessionsContributions']!('all', 'all')
    expect(spawnCli).toHaveBeenCalledTimes(8)
    expect(res).toEqual({ ok: true, value: [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'c' }, { sessionId: 'd' }] })
  })

  it('codeburn:getSessionsContributions fails whole when one slice fails', async () => {
    const spawnCli = vi.fn(async (args: string[]) => {
      if (args.includes('1/8')) throw new CliError('timeout', 'slow')
      return []
    })
    const handlers = createBridgeHandlers(deps({ spawnCli }))
    const res = await handlers['codeburn:getSessionsContributions']!('all', 'all')
    expect(res).toMatchObject({ ok: false })
    expect(spawnCli).toHaveBeenCalledTimes(2)
  })

  it('codeburn:cliStatus resolves from resolveCodeburnPath without spawning', async () => {
    const spawnCli = vi.fn()
    const handlers = createBridgeHandlers(deps({ spawnCli, resolveCodeburnPath: () => '/opt/homebrew/bin/codeburn' }))
    const res = await handlers['codeburn:cliStatus']!()
    expect(spawnCli).not.toHaveBeenCalled()
    expect(res).toEqual({ ok: true, value: { found: true, path: '/opt/homebrew/bin/codeburn' } })
  })
})

describe('createBridgeHandlers (IPC wiring)', () => {
  const withQuota = <T extends object>(value: T) => ({ ...value, getQuota: vi.fn(async () => []) })
  it('returns normalized quota through its own IPC channel and sanitizes unexpected failures', async () => {
    const base = { spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => null }
    const value = [{ provider: 'claude' as const, connection: 'connected' as const, primary: null, details: [], planLabel: 'Pro', footerLines: [] }]
    const ok = createBridgeHandlers({ ...base, getQuota: vi.fn(async () => value) })
    expect(await ok['codeburn:getQuota']!()).toEqual({ ok: true, value })

    const failed = createBridgeHandlers({ ...base, getQuota: vi.fn(async () => { throw new Error('Bearer secret sk-ant-leak') }) })
    const result = await failed['codeburn:getQuota']!()
    expect(result).toMatchObject({ ok: false, error: { kind: 'nonzero' } })
    expect(JSON.stringify(result)).not.toMatch(/secret|sk-ant-leak/)
  })
  it('getOverview spawns menubar-json for the period, omitting --provider for "all"', async () => {
    const { spawnCli, spawnCliAction, calls } = fakeSpawn()
    const handlers = createBridgeHandlers(withQuota({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
    const res = await handlers['codeburn:getOverview']!('30days', 'all')
    expect(calls[0]).toEqual(['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests'])
    expect(res).toEqual({ ok: true, value: { current: { cost: 12.34 } } })
  })

  it('asks a command line tool that predates --overview without it, and tries again five minutes later', async () => {
    const calls: string[][] = [], now = vi.spyOn(Date, 'now')
    const start = Date.now()
    now.mockReturnValue(start)
    const spawnCli = vi.fn(async (args: string[]) => {
      calls.push(args)
      if (args.includes('--overview')) throw new CliError('nonzero', "error: unknown option '--overview'")
      return { current: { cost: 1 } }
    })
    const handlers = createBridgeHandlers(withQuota({ spawnCli, spawnCliAction: vi.fn(), resolveCodeburnPath: () => null }))
    const ask = () => handlers['codeburn:getOverview']!('30days', 'all', undefined, undefined, undefined, undefined, false, true)
    expect(await ask()).toEqual({ ok: true, value: { current: { cost: 1 } } })
    expect(await ask()).toEqual({ ok: true, value: { current: { cost: 1 } } })
    expect(calls.map(args => args.includes('--overview'))).toEqual([true, false, false])
    now.mockReturnValue(start + 5 * 60_000)
    await ask()
    expect(calls.map(args => args.includes('--overview'))).toEqual([true, false, false, true, false])
    now.mockRestore()
  })

  it('adds --provider and --by-task when requested', async () => {
    const { spawnCli, spawnCliAction, calls } = fakeSpawn([])
    const handlers = createBridgeHandlers(withQuota({ spawnCli, spawnCliAction, resolveCodeburnPath: () => null }))
    await handlers['codeburn:getModels']!('week', 'claude', true)
    expect(calls[0]).toEqual(['models', '--format', 'json', '--period', 'week', '--min-cost', '0', '--provider', 'claude', '--by-task'])
  })

  it('returns an error envelope carrying the CliError kind', async () => {
    const spawnCli = vi.fn(async () => {
      throw new CliError('nonzero', 'boom')
    })
    const handlers = createBridgeHandlers(withQuota({ spawnCli, spawnCliAction: vi.fn(), resolveCodeburnPath: () => '/bin/codeburn' }))
    const res = await handlers['codeburn:getYield']!('today', 'all')
    expect(res).toEqual({ ok: false, error: { kind: 'nonzero', message: 'boom' } })
  })

  it('stopLines ends the other check', async () => {
    const stopYield = vi.fn()
    const handlers = createBridgeHandlers(withQuota({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), stopYield, resolveCodeburnPath: () => null }))
    expect(await handlers['codeburn:stopLines']!()).toEqual({ ok: true, value: null })
    expect(stopYield).toHaveBeenCalledWith('lines')
  })

  it('stopYield ends the running yield through the host', async () => {
    const stopYield = vi.fn()
    const handlers = createBridgeHandlers(withQuota({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), stopYield, resolveCodeburnPath: () => null }))
    expect(await handlers['codeburn:stopYield']!()).toEqual({ ok: true, value: null })
    expect(stopYield).toHaveBeenCalledTimes(1)
  })

  it('cliStatus reports the resolved binary path', async () => {
    const handlers = createBridgeHandlers(withQuota({
      spawnCli: vi.fn(),
      spawnCliAction: vi.fn(),
      resolveCodeburnPath: () => '/opt/homebrew/bin/codeburn',
    }))
    const res = await handlers['codeburn:cliStatus']!()
    expect(res).toEqual({ ok: true, value: { found: true, path: '/opt/homebrew/bin/codeburn' } })
  })
})

it('starts a recap, and counts the ones that were built', async () => {
  const track = vi.fn(), startRecap = vi.fn(async (onBuilt: () => void, _scope?: 'combined') => { onBuilt(); return 'http://127.0.0.1:4321' })
  const handlers = createBridgeHandlers({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => null, getQuota: vi.fn(async () => []), telemetry: { track }, startRecap } as unknown as Parameters<typeof createBridgeHandlers>[0])
  await expect(handlers['codeburn:startRecap']!()).resolves.toEqual({ ok: true, value: 'http://127.0.0.1:4321' })
  await handlers['codeburn:startRecap']!('combined')
  await handlers['codeburn:startRecap']!('--port')
  expect(startRecap.mock.calls.map(([, scope]) => scope)).toEqual([undefined, 'combined', undefined])
  // An older command line tool knows only this computer.
  startRecap.mockRejectedValueOnce(new Error("error: unknown option '--scope'"))
  await expect(handlers['codeburn:startRecap']!('combined')).resolves.toMatchObject({ ok: true })
  expect(startRecap.mock.calls.slice(3).map(([, scope]) => scope)).toEqual(['combined', undefined])
  startRecap.mockRejectedValueOnce(new Error('No space left'))
  await expect(handlers['codeburn:startRecap']!('combined')).resolves.toMatchObject({ ok: false })
  expect(track).toHaveBeenCalledWith('recap', { step: 'built' })
})

describe('createBridgeHandlers (IPC input validation)', () => {
  const withQuota = <T extends object>(value: T) => ({ ...value, getQuota: vi.fn(async () => []) })
  const REJECTIONS: Array<{ name: string; channel: string; args: unknown[] }> = [
    { name: 'unknown period', channel: 'codeburn:getOverview', args: ['yesterday', 'all'] },
    { name: 'provider with shell metacharacters', channel: 'codeburn:getOverview', args: ['30days', 'claude; rm -rf'] },
    { name: 'uppercase provider', channel: 'codeburn:getModels', args: ['week', 'Claude', false] },
    { name: 'malformed date range', channel: 'codeburn:getYield', args: ['today', 'all', { from: '2026/07/01', to: '2026-07-11' }] },
    { name: 'lowercase currency code', channel: 'codeburn:setCurrency', args: ['eur'] },
    { name: 'alias token that looks like a flag', channel: 'codeburn:addAlias', args: ['--evil', 'safe'] },
    { name: 'sync with an unknown action', channel: 'codeburn:deviceSync', args: ['delete'] },
    { name: 'sync without a valid ID', channel: 'codeburn:deviceSync', args: ['receive', '../bad', 'all'] },
    { name: 'device name that looks like a flag', channel: 'codeburn:removeDevice', args: ['-rf'] },
    { name: 'relative export path', channel: 'codeburn:exportData', args: ['json', 'all', 'relative/out'] },
    { name: 'compare model that looks like a flag', channel: 'codeburn:getCompare', args: ['month', 'all', '-a', 'model-b'] },
    { name: 'cohort model that looks like a flag', channel: 'codeburn:getCompareCohort', args: ['month', 'all', '-a', 'model-b'] },
    { name: 'cohort project identity containing NUL', channel: 'codeburn:getCompareCohort', args: ['month', 'all', 'model-a', 'model-b', undefined, ['bad\0id']] },
    { name: 'empty cohort project identity', channel: 'codeburn:getCompareCohort', args: ['month', 'all', 'model-a', 'model-b', undefined, ['']] },
    { name: 'unknown cohort category', channel: 'codeburn:getCompareCohort', args: ['month', 'all', 'model-a', 'model-b', undefined, undefined, 'not-a-category'] },
    { name: 'price override model that looks like a flag', channel: 'codeburn:setPriceOverride', args: ['-x', { input: 1, output: 2 }] },
    { name: 'non-positive price override rate', channel: 'codeburn:setPriceOverride', args: ['my-model', { input: 0, output: 2 }] },
    { name: 'non-finite price override rate', channel: 'codeburn:setPriceOverride', args: ['my-model', { input: 1, output: Number.POSITIVE_INFINITY }] },
    { name: 'remove price override model that looks like a flag', channel: 'codeburn:removePriceOverride', args: ['--all'] },
    { name: 'claude config source that looks like a flag', channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, '-rf'] },
    { name: 'claude config source with shell metacharacters', channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, 'id; rm -rf'] },
    { name: 'unknown scope', channel: 'codeburn:getOverview', args: ['30days', 'all', undefined, undefined, undefined, 'everything'] },
  ]

  it.each(REJECTIONS)('rejects $name with a bad-args envelope and never spawns', async ({ channel, args }) => {
    const { spawnCli, spawnCliAction } = fakeSpawn()
    const handlers = createBridgeHandlers(withQuota({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
    const res = await handlers[channel]!(...args)
    expect(res).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(spawnCli).not.toHaveBeenCalled()
    expect(spawnCliAction).not.toHaveBeenCalled()
  })

  it('still accepts the valid values those cases mutate', async () => {
    const { spawnCli, spawnCliAction, calls } = fakeSpawn()
    const handlers = createBridgeHandlers(withQuota({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
    await handlers['codeburn:exportData']!('json', 'all', '/tmp/out')
    expect(calls[0]).toEqual(['export', '-f', 'json', '-o', '/tmp/out', '--provider', 'all'])
  })
})

describe('createBridgeHandlers (quota force + redaction)', () => {
  it('threads the renderer force flag into getQuota', async () => {
    const base = { spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => null }
    const getQuota = vi.fn(async () => [])
    const handlers = createBridgeHandlers({ ...base, getQuota })
    await handlers['codeburn:getQuota']!(true)
    expect(getQuota).toHaveBeenLastCalledWith({ force: true })
    await handlers['codeburn:getQuota']!()
    expect(getQuota).toHaveBeenLastCalledWith({ force: false })
  })

  it('redacts secrets in ActionResult.stderr before it crosses IPC', async () => {
    const spawnCliAction = vi.fn(async () => ({ ok: false, stdout: '', stderr: 'auth failed: Bearer sk-ant-leak12345', code: 1 }))
    const handlers = createBridgeHandlers({ spawnCli: vi.fn(), spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn', getQuota: vi.fn(async () => []) })
    const res = await handlers['codeburn:setCurrency']!('EUR') as { ok: true; value: { stderr: string } }
    expect(res.ok).toBe(true)
    expect(res.value.stderr).not.toMatch(/sk-ant-leak|Bearer sk-ant/)
    expect(res.value.stderr).toContain('[REDACTED]')
  })
})

describe('createApplicationMenuTemplate', () => {
  it('keeps normal app roles while leaving CmdOrCtrl+R for renderer refresh', () => {
    const items = flattenMenuItems(createApplicationMenuTemplate(false))
    const roles = items.map(item => item.role).filter(Boolean)
    const accelerators = items.map(item => item.accelerator).filter(Boolean)

    expect(roles).toContain('copy')
    expect(roles).toContain('paste')
    expect(roles).toContain('quit')
    expect(roles).toContain('minimize')
    expect(roles).toContain('close')
    expect(roles).not.toContain('reload')
    expect(roles).not.toContain('forceReload')
    expect(accelerators).not.toContain('CmdOrCtrl+R')
    expect(accelerators).not.toContain('CommandOrControl+R')
  })

  it('keeps DevTools available in dev without adding reload menu items', () => {
    const roles = flattenMenuItems(createApplicationMenuTemplate(true)).map(item => item.role).filter(Boolean)

    expect(roles).toContain('toggleDevTools')
    expect(roles).not.toContain('reload')
    expect(roles).not.toContain('forceReload')
  })
})

describe('createBeforeQuitHandler', () => {
  it('flushes app_close to a fast endpoint before allowing quit', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cb-main-quit-'))
    try {
      const posts: Array<{ events: Array<{ name: string }> }> = []
      const fetchFn = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        posts.push(JSON.parse(String(init?.body)) as { events: Array<{ name: string }> })
        return { ok: true } as Response
      }) as unknown as typeof fetch
      const telemetry = new Telemetry({ stateDir, country: 'US', isPackaged: true, appVersion: '1', fetchFn })
      telemetry.completeOnboarding(true)
      await telemetry.flush() // isolate the final beat from the onboarding app_open
      posts.length = 0

      const quit = vi.fn()
      const killChildren = vi.fn()
      const handler = createBeforeQuitHandler({ getTelemetry: () => telemetry, killAll: killChildren, quit })
      const firstEvent = { preventDefault: vi.fn() }
      handler(firstEvent)

      expect(firstEvent.preventDefault).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
      expect(killChildren).toHaveBeenCalledOnce()
      expect(posts).toHaveLength(1)
      expect(posts[0]!.events.map(event => event.name)).toContain('app_close')

      const finalEvent = { preventDefault: vi.fn() }
      handler(finalEvent)
      expect(finalEvent.preventDefault).not.toHaveBeenCalled()
      expect(quit).toHaveBeenCalledOnce()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('allows quit at 1500ms when the endpoint never resolves and does not re-enter', async () => {
    vi.useFakeTimers()
    try {
      const trackClose = vi.fn()
      const flush = vi.fn(() => new Promise<boolean>(() => {}))
      const quit = vi.fn()
      const handler = createBeforeQuitHandler({
        getTelemetry: () => ({ trackClose, flush }),
        killAll: vi.fn(),
        quit,
      })

      const firstEvent = { preventDefault: vi.fn() }
      handler(firstEvent)
      const repeatedEvent = { preventDefault: vi.fn() }
      handler(repeatedEvent)

      expect(firstEvent.preventDefault).toHaveBeenCalledOnce()
      expect(repeatedEvent.preventDefault).toHaveBeenCalledOnce()
      expect(trackClose).toHaveBeenCalledOnce()
      expect(flush).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(1499)
      expect(quit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(quit).toHaveBeenCalledOnce()

      const finalEvent = { preventDefault: vi.fn() }
      handler(finalEvent)
      expect(finalEvent.preventDefault).not.toHaveBeenCalled()
      expect(quit).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for asynchronous child cleanup before the final exit', async () => {
    let releaseCleanup: (() => void) | undefined
    const cleanup = new Promise<void>(resolve => { releaseCleanup = resolve })
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      getTelemetry: () => null,
      killAll: () => cleanup,
      quit,
    })

    handler({ preventDefault: vi.fn() })
    await Promise.resolve()
    expect(quit).not.toHaveBeenCalled()

    releaseCleanup?.()
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
  })

  it('still flushes and quits when trackClose throws synchronously', async () => {
    const trackClose = vi.fn(() => { throw new Error('track close failed') })
    const flush = vi.fn(async () => true)
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      getTelemetry: () => ({ trackClose, flush }),
      killAll: vi.fn(),
      quit,
    })

    handler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
    expect(trackClose).toHaveBeenCalledOnce()
    expect(flush).toHaveBeenCalledOnce()
  })

  it('still quits when synchronous child cleanup throws', async () => {
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      getTelemetry: () => null,
      killAll: () => { throw new Error('child cleanup failed') },
      quit,
    })

    handler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
  })

  it('still quits when synchronous telemetry lookup throws', async () => {
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      getTelemetry: () => { throw new Error('telemetry lookup failed') },
      killAll: vi.fn(),
      quit,
    })

    handler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
  })

  it('does not wait for the timeout when telemetry cannot send yet', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cb-main-no-consent-'))
    try {
      const fetchFn = vi.fn() as unknown as typeof fetch
      const telemetry = new Telemetry({ stateDir, country: 'US', isPackaged: true, appVersion: '1', fetchFn })
      const quit = vi.fn()
      const handler = createBeforeQuitHandler({ getTelemetry: () => telemetry, killAll: vi.fn(), quit })

      handler({ preventDefault: vi.fn() })
      await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
      expect(fetchFn).not.toHaveBeenCalled()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('createQuitPath (quitAndInstall)', () => {
  function fakeUpdater(onQuitAndInstall: () => void) {
    const listeners: Record<string, (err: Error) => void> = {}
    return {
      autoDownload: true,
      checkForUpdates: vi.fn(async () => ({ updateInfo: { version: '0.9.27' } })),
      downloadUpdate: vi.fn(async () => { listeners['update-downloaded']?.(new Error('unused')) }),
      quitAndInstall: vi.fn(onQuitAndInstall),
      on: vi.fn((event: 'update-downloaded' | 'error', listener: (err: Error) => void) => { listeners[event] = listener }),
    } satisfies Updater
  }

  it('flushes first, bounded, and then lets the quit quitAndInstall starts pass untouched', async () => {
    vi.useFakeTimers()
    try {
      const trackClose = vi.fn()
      const flush = vi.fn(() => new Promise<boolean>(() => {}))
      const appQuit = vi.fn()
      const killAll = vi.fn()
      const quitPath = createQuitPath({ getTelemetry: () => ({ trackClose, flush }), killAll, quit: appQuit })
      // Electron: quitAndInstall closes the windows and quits, which emits before-quit.
      const updateQuit = { preventDefault: vi.fn() }
      const updater = fakeUpdater(() => quitPath.beforeQuit(updateQuit))
      const checker = createAutoUpdateChecker({ updater, currentVersion: '0.9.26', onChange: () => {}, beforeQuit: quitPath.beforeInstall })

      await checker.check()
      await checker.download()
      expect(trackClose).toHaveBeenCalledOnce()
      expect(killAll).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(1499)
      expect(updater.quitAndInstall).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(updater.quitAndInstall).toHaveBeenCalledOnce()
      expect(updateQuit.preventDefault).not.toHaveBeenCalled()
      expect(appQuit).not.toHaveBeenCalled()
      expect(trackClose).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failed install puts the flush back on the next quit', async () => {
    const appQuit = vi.fn()
    const killAll = vi.fn()
    const quitPath = createQuitPath({ getTelemetry: () => null, killAll, quit: appQuit })
    await quitPath.beforeInstall()
    const passThrough = { preventDefault: vi.fn() }
    quitPath.beforeQuit(passThrough)
    expect(passThrough.preventDefault).not.toHaveBeenCalled()

    quitPath.cancelInstall()
    const later = { preventDefault: vi.fn() }
    quitPath.beforeQuit(later)
    expect(later.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(appQuit).toHaveBeenCalledOnce())
    expect(killAll).toHaveBeenCalledTimes(2)
  })

  it('keeps the bounded flush on an ordinary quit', async () => {
    const appQuit = vi.fn()
    const quitPath = createQuitPath({ getTelemetry: () => null, killAll: vi.fn(), quit: appQuit })
    const event = { preventDefault: vi.fn() }
    quitPath.beforeQuit(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(appQuit).toHaveBeenCalledOnce())
  })
})

describe('handOffUpdate (--codeburn-update)', () => {
  it('checks, pushes the status, then downloads; without a checker it does nothing', async () => {
    const order: string[] = []
    const status = { currentVersion: '0.9.26', latestVersion: '0.9.27', updateAvailable: true, tag: 'desktop-v0.9.27', install: 'available' as const }
    const checker = {
      check: vi.fn(async () => { order.push('check'); return status }),
      download: vi.fn(async () => { order.push('download'); return status }),
    }
    const onStatus = vi.fn(() => { order.push('status') })
    await handOffUpdate(checker, onStatus)
    expect(order).toEqual(['check', 'status', 'download'])
    expect(onStatus).toHaveBeenCalledWith(status)

    await expect(handOffUpdate(null, onStatus)).resolves.toBeUndefined()
  })
})

describe('createBridgeHandlers (cold-start warmup)', () => {
  const base = (extra: object) => ({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => '/bin/codeburn', getQuota: vi.fn(async () => []), ...extra })

  it('gives the first overview a long timeout + progress env, then reverts once warmed', async () => {
    const opts: Array<Record<string, unknown> | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: Record<string, unknown>) => { opts.push(o); return { current: { cost: 1 } } })
    const emitProgress = vi.fn()
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress }))

    await handlers['codeburn:getOverview']!('30days', 'all')
    expect(opts[0]?.timeoutMs).toBe(10 * 60_000)
    expect((opts[0]?.extraEnv as Record<string, string> | undefined)?.CODEBURN_PROGRESS).toBe('1')
    expect(typeof opts[0]?.onStderr).toBe('function')
    expect(emitProgress).toHaveBeenCalledWith({ kind: 'done' })

    await handlers['codeburn:getOverview']!('30days', 'all')
    expect(opts[1]?.timeoutMs).toBeUndefined()
    expect(opts[1]?.extraEnv).toBeUndefined()
  })

  it('drops a warmed overview to background priority only when the prefetch flag is set', async () => {
    const opts: Array<Record<string, unknown> | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: Record<string, unknown>) => { opts.push(o); return { current: { cost: 1 } } })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))

    await handlers['codeburn:getOverview']!('30days', 'all') // cold warmup → interactive
    await handlers['codeburn:getOverview']!('30days', 'claude') // warmed, no flag → interactive
    await handlers['codeburn:getOverview']!('30days', 'grok', undefined, null, true) // prefetch → background

    expect(opts[0]?.priority).toBeUndefined()
    expect(opts[1]?.priority).toBeUndefined()
    expect(opts[2]?.priority).toBe('background')
  })

  it('stamps every read with the selection on screen, and only the ones ahead of time as background', async () => {
    const opts: Array<Record<string, unknown> | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: Record<string, unknown>) => { opts.push(o); return { current: { cost: 1 } } })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))
    const isStale = (o: Record<string, unknown> | undefined) => (o?.stale as () => boolean)()

    await handlers['codeburn:setSelection']!('week', 'all')
    await handlers['codeburn:getOverview']!('week', 'all')
    await handlers['codeburn:getYield']!('week', 'all', undefined, true)
    await handlers['codeburn:getOptimizeSnapshot']!('week', 'all')
    await handlers['codeburn:getOverview']!('week', 'claude', undefined, null, true)
    await handlers['codeburn:getOverview']!('week', 'all')
    const [coldPoll, yieldRead, snapshot, prefetch, warmPoll] = opts
    const reads = [yieldRead, snapshot, prefetch, coldPoll, warmPoll], all = (isLeft: boolean) => reads.map(() => isLeft)

    expect(reads.map(o => o?.priority)).toEqual(['background', 'background', 'background', undefined, undefined])
    expect(reads.map(isStale)).toEqual(all(false))

    await handlers['codeburn:setSelection']!('month', 'all')
    expect(reads.map(isStale)).toEqual(all(true))
    await handlers['codeburn:setSelection']!('week', 'all')
    expect(reads.map(isStale)).toEqual(all(false))
    await handlers['codeburn:setSelection']!('week', 'all', { from: '2026-07-01', to: '2026-07-11' })
    expect(reads.map(isStale)).toEqual(all(true))
    await handlers['codeburn:setSelection']!('week', 'all')

    // The project scope is part of the selection too.
    await handlers['codeburn:setTransientProject']!('/work/app')
    expect(reads.map(isStale)).toEqual(all(true))
  })

  it('keeps the lifetime pull request hint across period and range changes, but not across a tool or project change', async () => {
    const opts: Array<Record<string, unknown> | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: Record<string, unknown>) => { opts.push(o); return { current: { cost: 1 } } })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))
    await handlers['codeburn:getOverview']!('week', 'all')

    await handlers['codeburn:setSelection']!('week', 'all')
    await handlers['codeburn:getOverview']!('lifetime', 'all', undefined, undefined, true, undefined, true)
    const hint = opts.at(-1)!.stale as () => boolean

    await handlers['codeburn:setSelection']!('month', 'all')
    expect(hint()).toBe(false)
    await handlers['codeburn:setSelection']!('month', 'all', { from: '2026-07-01', to: '2026-07-11' })
    expect(hint()).toBe(false)
    await handlers['codeburn:setSelection']!('month', 'claude')
    expect(hint()).toBe(true)
    await handlers['codeburn:setSelection']!('week', 'all')
    expect(hint()).toBe(false)
    await handlers['codeburn:setTransientProject']!('/work/app')
    expect(hint()).toBe(true)
  })

  it('drops per-tool lifetime warm-ups when the period changes, but keeps the lifetime pull request hint', async () => {
    const opts: Array<Record<string, unknown> | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: Record<string, unknown>) => { opts.push(o); return { current: { cost: 1 } } })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))
    await handlers['codeburn:getOverview']!('week', 'all')

    await handlers['codeburn:setSelection']!('lifetime', 'all')
    await handlers['codeburn:getOverview']!('lifetime', 'claude', undefined, undefined, true)
    const warmClaude = opts.at(-1)!.stale as () => boolean
    await handlers['codeburn:getOverview']!('lifetime', 'codex', undefined, undefined, true)
    const warmCodex = opts.at(-1)!.stale as () => boolean
    await handlers['codeburn:getOverview']!('lifetime', 'all', undefined, undefined, true, undefined, true)
    const hint = opts.at(-1)!.stale as () => boolean
    expect([warmClaude(), warmCodex(), hint()]).toEqual([false, false, false])

    await handlers['codeburn:setSelection']!('week', 'all')
    expect([warmClaude(), warmCodex(), hint()]).toEqual([true, true, false])
  })

  it('drops nothing for a host that never reports a selection, as the IDE host does not', async () => {
    const opts: Array<Record<string, unknown> | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: Record<string, unknown>) => { opts.push(o); return [] })
    const handlers = createBridgeHandlers(base({ spawnCli }))

    await handlers['codeburn:getYield']!('week', 'all', undefined, true)
    await handlers['codeburn:setTransientProject']!('/work/app')
    await handlers['codeburn:getSessions']!('week', 'all', undefined, true)
    await handlers['codeburn:getOptimizeSnapshot']!('week', 'all')

    expect(opts.map(o => o && 'stale' in o)).toEqual([false, false, false])
    expect(FORWARDED_METHODS).not.toContain('setSelection')
  })

  it('classifies every first-click report warm as background without leaking the scheduler flag into argv', async () => {
    const calls: Array<{ args: string[]; opts?: Record<string, unknown> }> = []
    const spawnCli = vi.fn(async (args: string[], opts?: Record<string, unknown>) => {
      calls.push({ args, opts })
      return []
    })
    const handlers = createBridgeHandlers(base({ spawnCli }))
    const cases: Array<[string, unknown[]]> = [
      ['codeburn:getPlans', ['today', true]],
      ['codeburn:getModels', ['today', 'all', false, undefined, true]],
      ['codeburn:getSessions', ['today', 'all', undefined, true]],
      ['codeburn:getCompareModels', ['today', 'all', undefined, true]],
      ['codeburn:getYield', ['today', 'all', undefined, true]],
      ['codeburn:getSpendFlow', ['today', 'all', undefined, true]],
      ['codeburn:getBranchSpend', ['today', 'all', undefined, true]],
      ['codeburn:getOptimizeReport', ['today', 'all', undefined, true]],
    ]

    for (const [channel, args] of cases) await handlers[channel]!(...args)

    expect(calls).toHaveLength(cases.length)
    expect(calls.every(call => call.opts?.priority === 'background')).toBe(true)
    expect(calls.every(call => !call.args.includes('true'))).toBe(true)
  })

  it('re-arms the long timeout when the first overview fails (cache is still cold)', async () => {
    const opts: Array<{ timeoutMs?: number } | undefined> = []
    let n = 0
    const spawnCli = vi.fn(async (_args: string[], o?: { timeoutMs?: number }) => {
      opts.push(o)
      if (++n === 1) throw new CliError('timeout', 'timed out')
      return { current: { cost: 1 } }
    })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))

    expect(await handlers['codeburn:getOverview']!('30days', 'all')).toMatchObject({ ok: false })
    expect(await handlers['codeburn:getOverview']!('30days', 'all')).toMatchObject({ ok: true })
    expect(opts[0]?.timeoutMs).toBe(10 * 60_000)
    expect(opts[1]?.timeoutMs).toBe(10 * 60_000)
  })

  it('gives every section read the cold floor while hydration is still running', async () => {
    // The repro: the moment `ready` flipped, act report / plan spawned with the
    // plain 45s cap and were killed waiting behind the cold parse's lock.
    const opts: Array<{ timeoutMs?: number } | undefined> = []
    const spawnCli = vi.fn(async (_args: string[], o?: { timeoutMs?: number }) => {
      opts.push(o)
      return { current: { cost: 1 } }
    })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))

    await handlers['codeburn:getActReport']!()
    await handlers['codeburn:getPlans']!('30days')
    await handlers['codeburn:getOptimizeReport']!('30days', 'all')
    expect(opts.map(o => o?.timeoutMs)).toEqual([10 * 60_000, 10 * 60_000, 10 * 60_000])

    // Once the overview lands, the cold cache is hot and reads revert to the
    // plain default so a genuinely stuck child is still caught quickly.
    await handlers['codeburn:getOverview']!('30days', 'all')
    await handlers['codeburn:getActReport']!()
    expect(opts[4]?.timeoutMs).toBeUndefined()
  })

  it('flags a cold-hydration timeout so the renderer keeps the splash', async () => {
    const spawnCli = vi.fn(async () => { throw new CliError('timeout', 'no output for 45000ms') })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))

    expect(await handlers['codeburn:getActReport']!())
      .toMatchObject({ ok: false, error: { kind: 'timeout', cold: true } })
    expect(await handlers['codeburn:getOverview']!('30days', 'all'))
      .toMatchObject({ ok: false, error: { kind: 'timeout', cold: true } })
  })

  it('gives up the cold claim once the cold window itself has elapsed', async () => {
    // Without a bound this is a forever-splash: overviewWarmed only flips on
    // success, so an install that can never hydrate would keep every timeout
    // tagged cold and never reach the real error panel (or its CLI recovery).
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
      const spawnCli = vi.fn(async () => { throw new CliError('timeout', 'no output for 45000ms') })
      const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))

      expect(await handlers['codeburn:getOverview']!('30days', 'all'))
        .toMatchObject({ ok: false, error: { cold: true } })

      // Past the 10-minute cold floor, still failing: this is an error, not news
      // that indexing is in progress.
      vi.setSystemTime(new Date('2026-08-16T00:10:01Z'))
      const late = await handlers['codeburn:getOverview']!('30days', 'all') as { error: { kind: string; cold?: true } }
      expect(late.error.kind).toBe('timeout')
      expect(late.error.cold).toBeUndefined()
      expect((await handlers['codeburn:getActReport']!() as { error: { cold?: true } }).error.cold).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never flags a non-timeout failure as cold (a real error is real news)', async () => {
    const spawnCli = vi.fn(async () => { throw new CliError('nonzero', 'permission denied') })
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress: vi.fn() }))

    const res = await handlers['codeburn:getActReport']!() as { error: { cold?: true } }
    expect(res.error.cold).toBeUndefined()
  })

  it('parses CLI scan-progress stderr lines and forwards them to emitProgress', async () => {
    const spawnCli = vi.fn(async (_args: string[], o?: { onStderr?: (chunk: string) => void }) => {
      // A split line proves the reader buffers across chunks.
      o?.onStderr?.('CODEBURN_PROGRESS {"kind":"providers","providers":["claude","codex"]}\nCODEBURN_PROG')
      o?.onStderr?.('RESS {"kind":"tick","provider":"claude","done":5,"total":10}\nnoise line\n')
      return { current: { cost: 1 } }
    })
    const emitProgress = vi.fn()
    const handlers = createBridgeHandlers(base({ spawnCli, emitProgress }))
    await handlers['codeburn:getOverview']!('30days', 'all')

    expect(emitProgress).toHaveBeenCalledWith({ kind: 'providers', providers: ['claude', 'codex'] })
    expect(emitProgress).toHaveBeenCalledWith({ kind: 'tick', provider: 'claude', done: 5, total: 10 })
  })
})

describe('createBridgeHandlers (telemetry wiring)', () => {
  const fakeTelemetry = () => ({
    status: vi.fn(() => ({ installId: 'id-1', country: 'US', enabled: true, defaultEnabled: true, onboarded: false })),
    setEnabled: vi.fn((enabled: boolean) => ({ installId: 'id-2', country: 'US', enabled, defaultEnabled: true, onboarded: false })),
    completeOnboarding: vi.fn((enabled: boolean) => ({ installId: 'id-1', country: 'US', enabled, defaultEnabled: true, onboarded: true })),
    track: vi.fn(),
  })
  const deps = (telemetry: ReturnType<typeof fakeTelemetry> | null) => ({
    spawnCli: vi.fn(async () => ({ current: { cost: 1 } })),
    spawnCliAction: vi.fn(),
    resolveCodeburnPath: () => '/bin/codeburn',
    getQuota: vi.fn(async () => []),
    emitProgress: vi.fn(),
    telemetry,
  })

  it('exposes status/consent/track channels and forwards to the telemetry service', async () => {
    const telemetry = fakeTelemetry()
    const handlers = createBridgeHandlers(deps(telemetry))

    expect(await handlers['codeburn:telemetryStatus']!()).toMatchObject({ ok: true, value: { installId: 'id-1', onboarded: false } })
    expect(await handlers['codeburn:telemetrySetEnabled']!(false)).toMatchObject({ ok: true, value: { enabled: false } })
    expect(telemetry.setEnabled).toHaveBeenCalledWith(false)
    expect(await handlers['codeburn:telemetryOnboarded']!(true)).toMatchObject({ ok: true, value: { onboarded: true } })
    expect(telemetry.completeOnboarding).toHaveBeenCalledWith(true)
    await handlers['codeburn:telemetryTrack']!('section_view', { section: 'spend' })
    expect(telemetry.track).toHaveBeenCalledWith('section_view', { section: 'spend' })
  })

  it('returns null (not an error) when telemetry is unavailable', async () => {
    const handlers = createBridgeHandlers(deps(null))
    expect(await handlers['codeburn:telemetryStatus']!()).toEqual({ ok: true, value: null })
    expect(await handlers['codeburn:telemetryTrack']!('section_view', {})).toEqual({ ok: true, value: true })
  })

  it('tracks cold_start once on the first overview success, with duration', async () => {
    const telemetry = fakeTelemetry()
    const handlers = createBridgeHandlers(deps(telemetry))
    await handlers['codeburn:getOverview']!('30days', 'all')
    await handlers['codeburn:getOverview']!('30days', 'all')
    const coldStarts = telemetry.track.mock.calls.filter(([name]) => name === 'cold_start')
    expect(coldStarts.length).toBe(1)
    expect(coldStarts[0]![1]).toMatchObject({ timedOut: false })
    expect(typeof (coldStarts[0]![1] as { ms: number }).ms).toBe('number')
  })

  it('records cold_start exactly once across coalesced re-polls, with the first-attempt duration (no cumulative ladder)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    try {
      const telemetry = fakeTelemetry()
      // Coalescing: every same-arg cold re-poll joins the ONE in-flight child.
      let release!: (v: unknown) => void
      const shared = new Promise(res => { release = res })
      const spawnCli = vi.fn(() => shared)
      const handlers = createBridgeHandlers({ ...deps(telemetry), spawnCli })

      const p1 = handlers['codeburn:getOverview']!('30days', 'all') // anchors cold clock at t=0
      vi.setSystemTime(30_000)
      const p2 = handlers['codeburn:getOverview']!('30days', 'all')
      vi.setSystemTime(60_000)
      const p3 = handlers['codeburn:getOverview']!('30days', 'all')

      // The stuck child finally settles ~102.8s after launch.
      vi.setSystemTime(102_801)
      release({ current: { cost: 1 } })
      await Promise.all([p1, p2, p3])

      const coldStarts = telemetry.track.mock.calls.filter(([name]) => name === 'cold_start')
      expect(coldStarts.length).toBe(1)
      // One row, first-attempt duration — not the old 42801→72800→102801 ladder.
      expect(coldStarts[0]![1]).toMatchObject({ ms: 102_801, timedOut: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('records cold_start with timedOut:true when the first (cold) overview attempt times out', async () => {
    const telemetry = fakeTelemetry()
    const spawnCli = vi.fn(async () => { throw new CliError('timeout', 'timed out') })
    const handlers = createBridgeHandlers({ ...deps(telemetry), spawnCli })
    await handlers['codeburn:getOverview']!('30days', 'all')
    const coldStarts = telemetry.track.mock.calls.filter(([name]) => name === 'cold_start')
    expect(coldStarts.length).toBe(1)
    expect(coldStarts[0]![1]).toMatchObject({ timedOut: true })
  })

  it('does not re-emit cold_start on a warmup re-arm, keeping the first attempt timedOut:true', async () => {
    const telemetry = fakeTelemetry()
    let n = 0
    const spawnCli = vi.fn(async () => {
      if (++n === 1) throw new CliError('timeout', 'timed out') // first cold attempt: final timeout
      return { current: { cost: 1 } } // re-armed cold attempt succeeds
    })
    const handlers = createBridgeHandlers({ ...deps(telemetry), spawnCli })
    await handlers['codeburn:getOverview']!('30days', 'all')
    await handlers['codeburn:getOverview']!('30days', 'all')
    const coldStarts = telemetry.track.mock.calls.filter(([name]) => name === 'cold_start')
    expect(coldStarts.length).toBe(1)
    expect(coldStarts[0]![1]).toMatchObject({ timedOut: true })
  })

  it('answers a superseded read with its own kind, and tracks neither cli_error nor a cold start for it', async () => {
    const telemetry = fakeTelemetry()
    const handlers = createBridgeHandlers({ ...deps(telemetry), spawnCli: vi.fn(async () => { throw new Superseded() }) })
    const superseded = { ok: false, error: { kind: 'superseded', message: 'codeburn read superseded' } }

    expect(await handlers['codeburn:getYield']!('week', 'all', undefined, true)).toEqual(superseded)
    expect(await handlers['codeburn:getOverview']!('week', 'claude', undefined, null, true)).toEqual(superseded)
    expect(await handlers['codeburn:getOptimizeSnapshot']!('week', 'all')).toEqual(superseded)
    expect(telemetry.track).not.toHaveBeenCalled()
  })

  it('tracks cli_error with the failing kind and the CLI subcommand (cmd = argv[0])', async () => {
    const telemetry = fakeTelemetry()
    const failing = {
      ...deps(telemetry),
      spawnCli: vi.fn(async () => { throw new CliError('timeout', 'timed out') }),
    }
    const handlers = createBridgeHandlers(failing)
    await handlers['codeburn:getSessions']!('week', 'all')
    expect(telemetry.track).toHaveBeenCalledWith('cli_error', { cmd: 'sessions', kind: 'timeout', ms: '<1s' })
  })

  it('includes the resolution-stage detail for a not-found (self-diagnosing without a repro)', async () => {
    const telemetry = fakeTelemetry()
    const failing = {
      ...deps(telemetry),
      // Mirrors the Windows P0: bundled path present but rejected by the resolver.
      spawnCli: vi.fn(async () => { throw new CliError('not-found', 'codeburn CLI not found', 'bundled-not-absolute') }),
    }
    const handlers = createBridgeHandlers(failing)
    await handlers['codeburn:getPlans']!('week')
    expect(telemetry.track).toHaveBeenCalledWith('cli_error', { cmd: 'status', kind: 'not-found', detail: 'bundled-not-absolute', ms: '<1s' })
  })

  it('never leaks a path or message into cli_error telemetry, even when the error carries one', async () => {
    const telemetry = fakeTelemetry()
    const failing = {
      ...deps(telemetry),
      // A spawn-time ENOENT whose message embeds a filesystem path.
      spawnCli: vi.fn(async () => {
        throw new CliError('not-found', 'spawn C:\\Users\\alice\\secret\\codeburn.exe ENOENT', 'spawn-error')
      }),
    }
    const handlers = createBridgeHandlers(failing)
    await handlers['codeburn:getSessions']!('week', 'all')
    const props = telemetry.track.mock.calls.find(([name]) => name === 'cli_error')![1] as Record<string, unknown>
    expect(props).toEqual({ cmd: 'sessions', kind: 'not-found', detail: 'spawn-error', ms: '<1s' })
    expect(JSON.stringify(props)).not.toContain('secret')
    expect(JSON.stringify(props)).not.toContain('C:\\')
  })

  it('adds the exit code, a stderr reason label and a scoped provider, never the stderr or a project', async () => {
    const telemetry = fakeTelemetry()
    const handlers = createBridgeHandlers({
      ...deps(telemetry),
      spawnCli: vi.fn(async () => {
        throw new CliError('nonzero', "EACCES: permission denied, open '/Users/alice/secret/a.jsonl'", undefined, '1')
      }),
    })
    await handlers['codeburn:getSessions']!('week', 'codex')
    await handlers['codeburn:getOverview']!('week', 'all')
    const calls = telemetry.track.mock.calls.filter(([name]) => name === 'cli_error').map(([, props]) => props)
    expect(calls).toEqual([
      { cmd: 'sessions', kind: 'nonzero', ms: '<1s', exit: '1', reason: 'eacces', provider: 'codex' },
      { cmd: 'status', kind: 'nonzero', ms: '<1s', exit: '1', reason: 'eacces' },
    ])
    expect(JSON.stringify(calls)).not.toContain('secret')
  })

  it('forwards valid providerIssues from the overview payload as provider_read_fail', async () => {
    const telemetry = fakeTelemetry()
    const handlers = createBridgeHandlers({
      ...deps(telemetry),
      spawnCli: vi.fn(async () => ({
        current: { cost: 1 },
        providerIssues: [
          { provider: 'cursor', stage: 'locate', kind: 'eacces' },
          { provider: 'codex', stage: 'parse', kind: 'malformed' },
          { provider: '/Users/alice', stage: 'parse', kind: 'error' },
          { provider: 'kiro', stage: 'empty', kind: 'error' },
          { provider: 'zed', stage: 'parse', kind: 'EACCES: /Users/alice' },
        ],
      })),
    })
    await handlers['codeburn:getOverview']!('week', 'all')
    const forwarded = telemetry.track.mock.calls.filter(([name]) => name === 'provider_read_fail').map(([, props]) => props)
    expect(forwarded).toEqual([
      { provider: 'cursor', stage: 'locate', kind: 'eacces' },
      { provider: 'codex', stage: 'parse', kind: 'malformed' },
    ])
  })
})

// The renderer hands this a URL and the main process hands it to the shell, so the guard is
// what keeps a page from opening anything but the web. See app/electron/main.ts.
describe('externalUrlToOpen', () => {
  it('allows the web and nothing else', () => {
    expect(externalUrlToOpen('https://github.com/getagentseal/codeburn')).toBe('https://github.com/getagentseal/codeburn')
    expect(externalUrlToOpen('http://localhost:5173/')).toBe('http://localhost:5173/')
    expect(externalUrlToOpen('file:///etc/passwd')).toBeNull()
    expect(externalUrlToOpen('javascript:alert(1)')).toBeNull()
    expect(externalUrlToOpen('not a url')).toBeNull()
    expect(externalUrlToOpen('')).toBeNull()
  })

  // The one exception, by exact value: the Store build's Menu bar pane opens the Windows page
  // that owns launch at login there.
  it('allows the Windows startup-apps page on Windows, by exact value', () => {
    expect(externalUrlToOpen('ms-settings:startupapps', 'win32')).toBe('ms-settings:startupapps')
    expect(externalUrlToOpen('ms-settings:startupapps', 'darwin')).toBeNull()
    expect(externalUrlToOpen('ms-settings:privacy-webcam', 'win32')).toBeNull()
    expect(externalUrlToOpen('ms-settings:startupapps&more', 'win32')).toBeNull()
  })
})

describe('project filter', () => {
  const deps = (extra = {}) => ({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => null, getQuota: vi.fn(async () => []), ...extra })

  // The suite runs with CODEBURN_APP_FILTER='' (vitest.config.ts): a real
  // filter file must not reach any other assertion.
  async function withFilterFile<T>(body: (filterPath: string) => T | Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'codeburn-filter-'))
    const previous = process.env.CODEBURN_APP_FILTER
    process.env.CODEBURN_APP_FILTER = join(dir, 'app-filter.json')
    try {
      // Awaited, or the finally would undo it at the body's first await.
      return await body(process.env.CODEBURN_APP_FILTER)
    } finally {
      if (previous === undefined) delete process.env.CODEBURN_APP_FILTER
      else process.env.CODEBURN_APP_FILTER = previous
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('reads an empty filter when no file exists', async () => {
    await withFilterFile(() => {
      expect(readProjectFilter()).toEqual({ project: [], exclude: [] })
    })
  })

  it('round-trips a saved filter and scopes every fetch by it', async () => {
    await withFilterFile(async () => {
      expect(writeProjectFilter({ project: ['my-company'], exclude: ['scratch'] }))
        .toEqual({ project: ['my-company'], exclude: ['scratch'] })
      expect(readProjectFilter()).toEqual({ project: ['my-company'], exclude: ['scratch'] })

      const { spawnCli, spawnCliAction, calls } = fakeSpawn([])
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:getSessions']!('week', 'all')
      expect(calls[0]).toEqual(['sessions', '--format', 'json', '--period', 'week', '--project=my-company', '--exclude=scratch'])
      await handlers['codeburn:getSessionsContributions']!('week', 'all')
      expect(calls.slice(1, 9)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(part => ['sessions', '--format', 'json', '--contributions', '--period', 'week', '--project=my-company', '--exclude=scratch', '--part', `${part}/8`]))
      await handlers['codeburn:getBranchSpend']!('week', 'all')
      expect(calls[9]).toEqual(['spend', '--format', 'branch-json', '--period', 'week', '--project=my-company', '--exclude=scratch'])
      const rangeA = { from: '2026-07-01', to: '2026-07-07' }
      const rangeB = { from: '2026-07-08', to: '2026-07-14' }
      await handlers['codeburn:getPeriodCompare']!(rangeA, rangeB, 'all')
      expect(calls[10]).toEqual(['compare-periods', '--format', 'json', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--project=my-company', '--exclude=scratch'])
      // The drill-down too: a filtered-out project must not surface behind a
      // contribution row either.
      await handlers['codeburn:getPeriodCompareSessions']!(rangeA, rangeB, 'all', 'model', 'sonnet')
      expect(calls[11]).toEqual(['compare-periods', '--format', 'sessions', '--from-a', '2026-07-01', '--to-a', '2026-07-07', '--from-b', '2026-07-08', '--to-b', '2026-07-14', '--project=my-company', '--exclude=scratch', '--dimension', 'model', '--key', 'sonnet'])
      await handlers['codeburn:getCompareCohortModels']!('week', 'all')
      expect(calls[12]).toEqual(['compare', '--format', 'cohort-json', '--period', 'week', '--project=my-company', '--exclude=scratch'])
      // --project-id narrows WITHIN the saved filter; it never replaces it.
      await handlers['codeburn:getCompareCohort']!('week', 'all', 'model-a', 'model-b', undefined, ['/Users/gone/alpha'])
      expect(calls[13]).toEqual([
        'compare', '--format', 'cohort-json', '--period', 'week', '--project=my-company', '--exclude=scratch',
        '--model-a', 'model-a', '--model-b', 'model-b', '--project-id=/Users/gone/alpha',
      ])
    })
  })

  it('leaves the Projects pane fetch unfiltered so hidden projects stay listable', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: [], exclude: ['my-company'] })
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:getUnfilteredProjects']!()
      expect(calls[0]).toEqual(['report', '--format', 'json', '--period', 'lifetime'])
    })
  })

  // A filter has no period: a pattern excluding a project that was last touched
  // months ago is live on every screen. Asking for anything narrower than
  // lifetime returns a list that pattern is missing from, and the pane reads
  // that absence as "this exclude matches nothing".
  it('asks for the whole history, never the period on screen', async () => {
    await withFilterFile(async () => {
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:getUnfilteredProjects']!('today')
      expect(calls[0]).toEqual(['report', '--format', 'json', '--period', 'lifetime'])
    })
  })

  it('serves the local filtered overview when combined is asked for with a filter set', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: [], exclude: ['my-company'] })
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:getOverview']!('30days', 'all', undefined, undefined, undefined, 'combined')
      // No --scope combined: the CLI rejects it next to --exclude.
      expect(calls[0]).toEqual(['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--exclude=my-company'])
    })
  })

  it('still emits combined scope once the filter is empty again', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: [], exclude: [] })
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:getOverview']!('30days', 'all', undefined, undefined, undefined, 'combined')
      expect(calls[0]).toEqual(['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--scope', 'combined'])
    })
  })

  it('narrows every report to the top bar project without touching the saved filter', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: ['work'], exclude: ['scratch'] })
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      expect(await handlers['codeburn:setTransientProject']!('/Users/me/work/-app')).toEqual({ ok: true, value: undefined })
      await handlers['codeburn:getSessions']!('week', 'all')
      // The pick replaces the saved includes; the saved excludes still apply.
      expect(calls[0]).toEqual(['sessions', '--format', 'json', '--period', 'week', '--project==/Users/me/work/-app', '--exclude=scratch'])
      // A project pick is local data: combined is dropped like with any filter.
      await handlers['codeburn:getOverview']!('30days', 'all', undefined, undefined, undefined, 'combined')
      expect(calls[1]).toEqual(['status', '--format', 'menubar-json', '--period', '30days', '--no-timeline', '--no-optimize', '--no-pull-requests', '--project==/Users/me/work/-app', '--exclude=scratch'])
      // Not project-scoped: plans, the Projects pane list, and exports.
      await handlers['codeburn:getPlans']!('week')
      expect(calls[2]).toEqual(['status', '--format', 'json', '--period', 'week'])
      await handlers['codeburn:getUnfilteredProjects']!()
      expect(calls[3]).toEqual(['report', '--format', 'json', '--period', 'lifetime'])
      await handlers['codeburn:exportData']!('json', 'all', '/tmp/out')
      expect(calls[4]).toEqual(['export', '-f', 'json', '-o', '/tmp/out', '--provider', 'all', '--project=work', '--exclude=scratch'])
      expect(readProjectFilter()).toEqual({ project: ['work'], exclude: ['scratch'] })

      await handlers['codeburn:setTransientProject']!(null)
      await handlers['codeburn:getSessions']!('week', 'all')
      expect(calls[5]).toEqual(['sessions', '--format', 'json', '--period', 'week', '--project=work', '--exclude=scratch'])
    })
  })

  it('accepts the temporary-folders row for the top bar pick', async () => {
    const { spawnCli, spawnCliAction, calls } = fakeSpawn()
    const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
    expect(await handlers['codeburn:setTransientProject']!('@temp')).toEqual({ ok: true, value: undefined })
    await handlers['codeburn:getSessions']!('week', 'all')
    expect(calls[0]).toEqual(['sessions', '--format', 'json', '--period', 'week', '--project==@temp'])
  })

  it('accepts only an absolute project path for the top bar pick', async () => {
    const { spawnCli, spawnCliAction, calls } = fakeSpawn()
    const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
    for (const bad of ['app', '', '--all', '/a\0b', 42, undefined]) {
      expect(await handlers['codeburn:setTransientProject']!(bad)).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    }
    await handlers['codeburn:getSessions']!('week', 'all')
    expect(calls[0]).toEqual(['sessions', '--format', 'json', '--period', 'week'])
  })

  it('drops blanks and duplicates on write, but keeps encoded names starting with "-"', async () => {
    await withFilterFile(() => {
      expect(writeProjectFilter({ project: ['  my-company  ', 'my-company', '', '-Users-me-Web-my-company', 7], exclude: 7 }))
        .toEqual({ project: ['my-company', '-Users-me-Web-my-company'], exclude: [] })
    })
  })

  it('expands a leading ~ so the pane and the CLI resolve the same path', async () => {
    await withFilterFile(filterPath => {
      const home = homedir().replace(/\\/g, '/')
      expect(writeProjectFilter({ project: ['~/work/app'], exclude: ['~'] }))
        .toEqual({ project: [`${home}/work/app`], exclude: [home] })
      // Also on the way out: the file can be hand-edited with a tilde the
      // renderer has no way to resolve.
      writeFileSync(filterPath, JSON.stringify({ exclude: ['~/work/other'] }))
      expect(readProjectFilter()).toEqual({ project: [], exclude: [`${home}/work/other`] })
    })
  })

  it('reads a hand-written bare string as one pattern instead of dropping it', async () => {
    await withFilterFile(filterPath => {
      writeFileSync(filterPath, JSON.stringify({ exclude: 'my-company' }))
      expect(readProjectFilter()).toEqual({ project: [], exclude: ['my-company'] })
    })
  })

  it('carries the filter into an export, which writes project names to a file', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: [], exclude: ['my-company'] })
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:exportData']!('csv', 'all', '/tmp/out')
      expect(calls[0]).toContain('--exclude=my-company')
    })
  })

  it('passes a pattern starting with "-" as --opt=value so it cannot parse as a flag', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: [], exclude: ['-Users-me-Web-Github-notes-app'] })
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      await handlers['codeburn:getSessions']!('week', 'all')
      expect(calls[0]).toEqual(['sessions', '--format', 'json', '--period', 'week', '--exclude=-Users-me-Web-Github-notes-app'])
    })
  })

  it('keeps the last known filter when the file is malformed rather than unhiding', async () => {
    await withFilterFile(filterPath => {
      writeProjectFilter({ project: [], exclude: ['my-company'] })
      expect(readProjectFilter()).toEqual({ project: [], exclude: ['my-company'] })
      writeFileSync(filterPath, '{ not json')
      expect(readProjectFilter()).toEqual({ project: [], exclude: ['my-company'] })
    })
  })

  it('shows everything again once the file is gone', async () => {
    await withFilterFile(filterPath => {
      writeProjectFilter({ project: [], exclude: ['my-company'] })
      expect(readProjectFilter()).toEqual({ project: [], exclude: ['my-company'] })
      rmSync(filterPath)
      expect(readProjectFilter()).toEqual({ project: [], exclude: [] })
    })
  })

  it('picks up an edit made outside the app', async () => {
    await withFilterFile(filterPath => {
      writeProjectFilter({ project: ['my-company'], exclude: [] })
      expect(readProjectFilter()).toEqual({ project: ['my-company'], exclude: [] })
      // No utimes bump: same millisecond, so only size and inode catch it.
      writeFileSync(filterPath, JSON.stringify({ project: ['side-project'], exclude: [] }))
      expect(readProjectFilter()).toEqual({ project: ['side-project'], exclude: [] })
    })
  })

  // The cache is per-process and empty on the FIRST read of a launch, which is
  // exactly when an unreadable file must not be flattened into "no filter".
  // A directory where the file belongs makes statSync succeed and readFileSync
  // fail, the same shape as a half-written file with nothing cached yet.
  it('refuses to report an empty filter when the file cannot be read', async () => {
    await withFilterFile(filterPath => {
      mkdirSync(filterPath)
      expect(() => readProjectFilter()).toThrow(/Could not read the project filter/)
    })
  })

  // statSync rejects EACCES and EIO exactly the way it rejects ENOENT, so only
  // the errno separates "there is no filter" from "the filter did not load".
  it('refuses to report an empty filter when the path cannot be stat-ed', async () => {
    await withFilterFile(filterPath => {
      writeFileSync(filterPath, JSON.stringify({ exclude: ['my-company'] }))
      const previous = process.env.CODEBURN_APP_FILTER
      // The parent is a file, so this stats ENOTDIR rather than ENOENT.
      process.env.CODEBURN_APP_FILTER = join(filterPath, 'app-filter.json')
      try {
        expect(() => readProjectFilter()).toThrow(/Could not read the project filter/)
      } finally {
        process.env.CODEBURN_APP_FILTER = previous
      }
    })
  })

  it('fails a fetch closed rather than spawning it unfiltered', async () => {
    await withFilterFile(async filterPath => {
      mkdirSync(filterPath)
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      const res = await handlers['codeburn:getSessions']!('week', 'all')
      expect(calls).toEqual([])
      expect(res).toMatchObject({ ok: false, error: { kind: 'nonzero' } })
    })
  })

  // The renderer drops to local scope from what this channel reports. An empty
  // filter here would re-offer Combined, whose total is unfilterable by design.
  it('reports the read failure to the pane instead of an empty filter', async () => {
    await withFilterFile(async filterPath => {
      mkdirSync(filterPath)
      const handlers = createBridgeHandlers(deps({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => '/bin/codeburn' }))
      expect(await handlers['codeburn:getProjectFilter']!()).toMatchObject({ ok: false, error: { kind: 'nonzero' } })
    })
  })

  it('never falls back to a combined overview when the filter cannot be read', async () => {
    await withFilterFile(async filterPath => {
      mkdirSync(filterPath)
      const { spawnCli, spawnCliAction, calls } = fakeSpawn()
      const handlers = createBridgeHandlers(deps({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      const res = await handlers['codeburn:getOverview']!('30days', 'all', undefined, undefined, undefined, 'combined')
      expect(calls).toEqual([])
      expect(res).toMatchObject({ ok: false })
    })
  })

  /** Records every path writeFileSync is aimed at, and still performs the write. */
  function recordWrites(): { targets: string[]; restore: () => void } {
    const targets: string[] = []
    const real = fs.writeFileSync
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((target, data, options) => {
      targets.push(String(target))
      return real(target, data, options)
    }) as typeof fs.writeFileSync)
    return { targets, restore: () => spy.mockRestore() }
  }

  // A write straight over the live path can be interrupted, and a truncated
  // filter is an unreadable one. Same staging rule as saveConfig in src/config.ts.
  it('stages the write and renames it into place, never writing the live path', async () => {
    await withFilterFile(filterPath => {
      const { targets, restore } = recordWrites()
      try {
        writeProjectFilter({ project: [], exclude: ['my-company'] })
      } finally {
        restore()
      }
      expect(targets).toHaveLength(1)
      expect(targets[0]).not.toBe(filterPath)
      expect(readdirSync(dirname(filterPath))).toEqual(['app-filter.json'])
      expect(readProjectFilter()).toEqual({ project: [], exclude: ['my-company'] })
    })
  })

  // A staged file that outlived a failed rename is the half-written JSON the
  // staging exists to prevent, sitting one directory entry away from the real one.
  it('cleans up the staged file when the rename cannot land', async () => {
    await withFilterFile(filterPath => {
      mkdirSync(filterPath)
      writeFileSync(join(filterPath, 'occupied'), '')
      const { targets, restore } = recordWrites()
      try {
        expect(() => writeProjectFilter({ project: [], exclude: ['my-company'] })).toThrow()
      } finally {
        restore()
      }
      expect(targets).toHaveLength(1)
      expect(existsSync(targets[0]!)).toBe(false)
    })
  })

  // `codeburn export` prints prose and exits 0 when every period is empty, which
  // an exclude list covering every project now makes reachable from a click.
  it('reports an export that wrote nothing as a failure', async () => {
    await withFilterFile(async () => {
      writeProjectFilter({ project: [], exclude: ['my-company'] })
      const spawnCliAction = vi.fn(async () => ({ ok: true, stdout: '\n  No usage data found.\n', stderr: '', code: 0 }))
      const handlers = createBridgeHandlers(deps({ spawnCli: vi.fn(), spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      const res = await handlers['codeburn:exportData']!('csv', 'all', '/tmp/out')
      expect(res).toMatchObject({ ok: true, value: { ok: false, stderr: expect.stringMatching(/Nothing to export/) } })
      expect((res as { value: { savedPath?: string } }).value.savedPath).toBeUndefined()
    })
  })

  it('keeps an export that named a saved path successful, and reports where it landed', async () => {
    await withFilterFile(async () => {
      // CSV nests a dated folder inside the picked destination, so the toast
      // must name the CLI's path, not the argument it was given.
      const spawnCliAction = vi.fn(async () => ({ ok: true, stdout: '\n  Exported (Today + 7 Days + 30 Days) to: /tmp/out/codeburn-export-2026-09-19\n', stderr: '', code: 0 }))
      const handlers = createBridgeHandlers(deps({ spawnCli: vi.fn(), spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      const res = await handlers['codeburn:exportData']!('csv', 'all', '/tmp/out')
      expect(res).toMatchObject({ ok: true, value: { ok: true, savedPath: '/tmp/out/codeburn-export-2026-09-19' } })
    })
  })

  it('reports the JSON export path the CLI chose, extension and all', async () => {
    await withFilterFile(async () => {
      // JSON lands inside the picked folder too, as a dated file.
      const spawnCliAction = vi.fn(async () => ({ ok: true, stdout: '\n  Exported (Today + 7 Days + 30 Days) to: /tmp/out/codeburn-export-2026-09-19.json\n', stderr: '', code: 0 }))
      const handlers = createBridgeHandlers(deps({ spawnCli: vi.fn(), spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn' }))
      const res = await handlers['codeburn:exportData']!('json', 'all', '/tmp/out')
      expect(res).toMatchObject({ ok: true, value: { ok: true, savedPath: '/tmp/out/codeburn-export-2026-09-19.json' } })
    })
  })

  it('persists nothing while the filter is disabled by env', () => {
    const previous = process.env.CODEBURN_APP_FILTER
    process.env.CODEBURN_APP_FILTER = ''
    try {
      expect(writeProjectFilter({ project: ['my-company'], exclude: [] })).toEqual({ project: [], exclude: [] })
      expect(readProjectFilter()).toEqual({ project: [], exclude: [] })
    } finally {
      if (previous === undefined) delete process.env.CODEBURN_APP_FILTER
      else process.env.CODEBURN_APP_FILTER = previous
    }
  })
})

describe('codeburn:setCursorSync', () => {
  it('writes only the shared config cursorSync key, clearing it when on', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cb-cursor-sync-'))
    const previous = process.env.HOME
    process.env.HOME = home
    try {
      const config = join(home, '.config', 'codeburn', 'config.json')
      mkdirSync(dirname(config), { recursive: true })
      writeFileSync(config, JSON.stringify({ language: 'fr', currency: { code: 'EUR' } }))
      const handlers = createBridgeHandlers({ spawnCli: vi.fn(), spawnCliAction: vi.fn(), resolveCodeburnPath: () => null, getQuota: vi.fn(async () => []) })
      expect(await handlers['codeburn:getCursorSync']!()).toEqual({ ok: true, value: true })
      expect(await handlers['codeburn:setCursorSync']!(false)).toEqual({ ok: true, value: undefined })
      expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toEqual({ language: 'fr', currency: { code: 'EUR' }, cursorSync: false })
      expect(await handlers['codeburn:getCursorSync']!()).toEqual({ ok: true, value: false })
      await handlers['codeburn:setCursorSync']!(true)
      expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toEqual({ language: 'fr', currency: { code: 'EUR' } })
      expect(await handlers['codeburn:setCursorSync']!('off')).toMatchObject({ ok: false })
      for (const body of ['null', '[1,2]', '{ not json']) {
        writeFileSync(config, body)
        expect(await handlers['codeburn:setCursorSync']!(false)).toMatchObject({ ok: false })
        expect(fs.readFileSync(config, 'utf8')).toBe(body)
      }
    } finally {
      process.env.HOME = previous
      rmSync(home, { recursive: true, force: true })
    }
  })
})

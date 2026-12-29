import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { aggregateAudit } from '../../src/audit-report.js'
import { aggregateProjectsIntoDays } from '../../src/day-aggregator.js'
import { exportCsv, exportJson } from '../../src/export.js'
import { aggregateModelTotals } from '../../src/model-breakdown.js'
import { aggregateModels } from '../../src/models-report.js'
import { calculateCost, findUnpricedModels, isExpectedFreeModel, loadPricing, recordedCostFallback, resolveCanonicalModelId } from '../../src/models.js'
import { buildOverviewBlock, rangeOfDays } from '../../src/overview-block.js'
import { renderOverview } from '../../src/overview.js'
import { clearSessionCache, parseAllSessions } from '../../src/parser.js'
import { foldedSessionRows } from '../../src/sessions-report.js'
import { buildPeriodData } from '../../src/usage-aggregator.js'

// Blast-radius regression tests proving QwenPaw's `qwenpaw-local/` scoping
// leaves OpenCode's recorded spend on `ollama/*` & `lmstudio/*` and OpenClaw's
// model rollup for `deepseek-r1` + `ollama/deepseek-r1` completely untouched.
describe('qwenpaw local-runner scoping - zero blast radius on other providers', () => {
  let workDir: string
  let cacheDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'qwenpaw-blast-work-'))
    cacheDir = await mkdtemp(join(tmpdir(), 'qwenpaw-blast-cache-'))
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    clearSessionCache()
    await loadPricing()
  })

  afterEach(async () => {
    clearSessionCache()
    await rm(workDir, { recursive: true, force: true })
    await rm(cacheDir, { recursive: true, force: true })
  })

  it('preserves OpenCode recorded spend on ollama/ and lmstudio/ models across cold parse, warm cache, and audit', async () => {
    const ocDir = join(workDir, 'opencode-local-paid')
    const storage = join(ocDir, 'storage')
    const sessionId = 'ses_oc_local_paid'
    const createdMs = Date.parse('2026-12-29T10:00:00.000Z')

    await mkdir(join(storage, 'session', 'global'), { recursive: true })
    await writeFile(join(storage, 'session', 'global', `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      slug: 'local-paid',
      version: '1.1.65',
      projectID: 'global',
      directory: '/Users/test/opencode-local-paid',
      title: 'Paid custom local endpoints',
      time: { created: createdMs, updated: createdMs + 5000 },
    }))
    await mkdir(join(storage, 'message', sessionId), { recursive: true })
    await writeFile(join(storage, 'message', sessionId, 'msg_ollama.json'), JSON.stringify({
      id: 'msg_ollama',
      sessionID: sessionId,
      role: 'assistant',
      providerID: 'ollama',
      modelID: 'ollama/deepseek-r1',
      cost: 0.17,
      tokens: { input: 10000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: createdMs + 1000 },
    }))
    await mkdir(join(storage, 'part', 'msg_ollama'), { recursive: true })
    await writeFile(join(storage, 'part', 'msg_ollama', 'prt_000.json'), JSON.stringify({
      type: 'text',
      text: 'paid ollama response',
    }))
    await writeFile(join(storage, 'message', sessionId, 'msg_lmstudio.json'), JSON.stringify({
      id: 'msg_lmstudio',
      sessionID: sessionId,
      role: 'assistant',
      providerID: 'lmstudio',
      modelID: 'lmstudio/custom-model',
      cost: 0.17,
      tokens: { input: 10000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: createdMs + 2000 },
    }))
    await mkdir(join(storage, 'part', 'msg_lmstudio'), { recursive: true })
    await writeFile(join(storage, 'part', 'msg_lmstudio', 'prt_000.json'), JSON.stringify({
      type: 'text',
      text: 'paid lmstudio response',
    }))
    // Exact same literal model ID that QwenPaw emits for local Ollama calls:
    // because this call comes from OpenCode (not QwenPaw), its $0.17 recorded
    // charge must survive cold parse, warm cache, audit, models report, and coverage!
    await writeFile(join(storage, 'message', sessionId, 'msg_qwenpaw_literal.json'), JSON.stringify({
      id: 'msg_qwenpaw_literal',
      sessionID: sessionId,
      role: 'assistant',
      providerID: 'custom',
      modelID: 'qwenpaw-local/ollama/deepseek-r1',
      cost: 0.17,
      tokens: { input: 10000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: createdMs + 3000 },
    }))
    await mkdir(join(storage, 'part', 'msg_qwenpaw_literal'), { recursive: true })
    await writeFile(join(storage, 'part', 'msg_qwenpaw_literal', 'prt_000.json'), JSON.stringify({
      type: 'text',
      text: 'paid custom literal qwenpaw-local response',
    }))

    // Same literal model id inside a real QwenPaw ledger alongside a paid cloud deepseek-r1 row.
    const qpDir = join(workDir, 'qwenpaw-data')
    await mkdir(qpDir, { recursive: true })
    await writeFile(join(qpDir, 'token_usage.json'), JSON.stringify({
      '2026-12-29': {
        'default\u001follama\u001fdeepseek-r1': {
          provider_id: 'ollama',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'default',
        },
        'default\u001fdeepseek\u001fdeepseek-r1': {
          provider_id: 'deepseek',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'default',
        },
      },
    }))

    process.env['OPENCODE_DATA_DIR'] = ocDir
    process.env['QWENPAW_WORKING_DIR'] = qpDir
    const range = {
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2026-12-30T23:59:59.999Z'),
    }

    // Provenance gating checks
    expect(isExpectedFreeModel('ollama/deepseek-r1', 'opencode')).toBe(false)
    expect(isExpectedFreeModel('lmstudio/custom-model', 'opencode')).toBe(false)
    expect(isExpectedFreeModel('qwenpaw-local/ollama/deepseek-r1', 'opencode')).toBe(false)
    expect(isExpectedFreeModel('qwenpaw-local/ollama/deepseek-r1')).toBe(false)
    expect(isExpectedFreeModel('qwenpaw-local/ollama/deepseek-r1', 'qwenpaw')).toBe(true)
    expect(recordedCostFallback('qwenpaw-local/ollama/deepseek-r1', 0, 0.17, 'opencode')).toBe(0.17)
    expect(recordedCostFallback('qwenpaw-local/ollama/deepseek-r1', 0, 0.17, 'qwenpaw')).toBeUndefined()
    expect(resolveCanonicalModelId('qwenpaw-local/ollama/deepseek-r1', 'opencode')).toBe('deepseek-r1')
    expect(resolveCanonicalModelId('qwenpaw-local/ollama/deepseek-r1', 'qwenpaw')).toBe('qwenpaw-local/ollama/deepseek-r1')

    const expectedCloudDeepSeek = calculateCost('deepseek-r1', 25000, 4000, 0, 0, 0, 'standard', 0, 'qwenpaw')
    expect(expectedCloudDeepSeek).toBeGreaterThan(0)

    const ocCold = await parseAllSessions(range, 'opencode')
    const qpCold = await parseAllSessions(range, 'qwenpaw')
    clearSessionCache()
    const ocWarm = await parseAllSessions(range, 'opencode')
    const qpWarm = await parseAllSessions(range, 'qwenpaw')

    for (const [ocProjects, qpProjects] of [[ocCold, qpCold], [ocWarm, qpWarm]] as const) {
      // 1. OpenCode keeps all three $0.17 recorded charges ($0.51 total), including literal qwenpaw-local/ollama/deepseek-r1.
      expect(ocProjects).toHaveLength(1)
      expect(ocProjects[0]!.totalCostUSD).toBeCloseTo(0.51, 10)
      const ocCalls = ocProjects[0]!.sessions.flatMap(s => s.turns).flatMap(t => t.assistantCalls)
      expect(ocCalls).toHaveLength(3)
      for (const call of ocCalls) {
        expect(call.costUSD).toBeCloseTo(0.17, 10)
        expect(call.costBasis).toBe('recorded')
      }

      // 2. Combined audit keeps OpenCode literal qwenpaw-local/ollama/deepseek-r1 ($0.17) separate from QwenPaw local ($0.00).
      const combined = [...ocProjects, ...qpProjects]
      const auditRows = await aggregateAudit(combined)
      const ocLiteralAudit = auditRows.find(r => r.provider === 'opencode' && r.model === 'qwenpaw-local/ollama/deepseek-r1')!
      const qpLocalAudit = auditRows.find(r => r.provider === 'qwenpaw' && r.model === 'qwenpaw-local/ollama/deepseek-r1')!
      const qpCloudAudit = auditRows.find(r => r.provider === 'qwenpaw' && r.model === 'deepseek-r1')!
      expect(ocLiteralAudit.attributedCostUSD).toBeCloseTo(0.17, 10)
      expect(qpLocalAudit.attributedCostUSD).toBe(0)
      expect(qpLocalAudit.modelDisplayName).toBe('qwenpaw-local/ollama/deepseek-r1')
      expect(qpCloudAudit.attributedCostUSD).toBeCloseTo(expectedCloudDeepSeek, 10)

      // 3. Combined models report keeps QwenPaw local ($0) separate from QwenPaw cloud and preserves OpenCode $0.51 spend.
      const modelRows = await aggregateModels(combined, { minCostUSD: 0 })
      const qpLocalModelRow = modelRows.find(r => r.provider === 'qwenpaw' && r.model === 'qwenpaw-local/ollama/deepseek-r1')!
      const qpCloudModelRow = modelRows.find(r => r.provider === 'qwenpaw' && r.model === 'deepseek-r1')!
      const ocTotalModelCost = modelRows.filter(r => r.provider === 'opencode').reduce((s, r) => s + r.costUSD, 0)
      expect(qpLocalModelRow.costUSD).toBe(0)
      expect(qpLocalModelRow.modelDisplayName).toBe('qwenpaw-local/ollama/deepseek-r1')
      expect(qpCloudModelRow.modelDisplayName).toBe('DeepSeek R1')
      expect(qpCloudModelRow.costUSD).toBeCloseTo(expectedCloudDeepSeek, 10)
      expect(ocTotalModelCost).toBeCloseTo(0.51, 10)

      // 4. Period aggregation & model-breakdown keep 100% coverage and 0 unpriced models across the combined run.
      const period = buildPeriodData('Today', combined)
      expect(period.cost).toBeCloseTo(0.51 + expectedCloudDeepSeek, 10)
      expect(period.unpricedModels).toEqual([])
      expect(period.pricingCoverage).toBe(1)

      const breakdown = aggregateModelTotals(combined)
      expect(breakdown['qwenpaw-local/ollama/deepseek-r1']!.costUSD).toBe(0)
      expect(breakdown['qwenpaw-local/ollama/deepseek-r1']!.provider).toBe('qwenpaw')
      expect(findUnpricedModels(Object.entries(breakdown).map(([model, d]) => ({
        model,
        calls: d.calls,
        cost: d.costUSD,
        tokens: d.freshInput + d.cacheRead + d.cacheWrite,
        provider: d.provider,
      })))).toEqual([])
    }
  })

  it('keeps OpenClaw deepseek-r1 ($0.34) and ollama/deepseek-r1 ($0.17) rolled up into one $0.51 row', async () => {
    const fakeHome = join(workDir, 'openclaw-home')
    const sessionsDir = join(fakeHome, '.openclaw', 'agents', 'main', 'sessions')
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(join(sessionsDir, 'sess-oclaw.jsonl'), [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-oclaw', timestamp: '2026-12-29T10:00:00.000Z', cwd: '/tmp/oclaw' }),
      JSON.stringify({
        type: 'message', id: 'u1', timestamp: '2026-12-29T10:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'compare models' }] },
      }),
      JSON.stringify({
        type: 'message', id: 'a1', timestamp: '2026-12-29T10:00:02.000Z',
        message: {
          role: 'assistant', model: 'deepseek-r1',
          content: [{ type: 'text', text: 'one' }],
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { total: 0.34 } },
        },
      }),
      JSON.stringify({
        type: 'message', id: 'a2', timestamp: '2026-12-29T10:00:04.000Z',
        message: {
          role: 'assistant', model: 'ollama/deepseek-r1',
          content: [{ type: 'text', text: 'two' }],
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { total: 0.17 } },
        },
      }),
    ].join('\n'))

    process.env['HOME'] = fakeHome
    process.env['USERPROFILE'] = fakeHome
    const range = {
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2026-12-30T23:59:59.999Z'),
    }

    const cold = await parseAllSessions(range, 'openclaw')
    clearSessionCache()
    const warm = await parseAllSessions(range, 'openclaw')

    for (const projects of [cold, warm]) {
      const period = buildPeriodData('Today', projects)
      expect(period.models).toHaveLength(1)
      expect(period.models[0]!.name).toBe('DeepSeek R1')
      expect(period.models[0]!.cost).toBeCloseTo(0.51, 10)
      expect(period.models[0]!.calls).toBe(2)
    }
  })

  it('threads provider provenance in overview, JSON/CSV record exports (both orders), and breakdown-block', async () => {
    const literalId = 'qwenpaw-local/ollama/deepseek-r1'
    const qpDir = join(workDir, 'qp-overview-export')
    await mkdir(qpDir, { recursive: true })
    await writeFile(join(qpDir, 'token_usage.json'), JSON.stringify({
      '2026-12-29': {
        'default\u001follama\u001fdeepseek-r1': {
          provider_id: 'ollama',
          model_name: 'deepseek-r1',
          prompt_tokens: 25000,
          completion_tokens: 4000,
          call_count: 1,
          agent_id: 'default',
        },
      },
    }))
    process.env['QWENPAW_WORKING_DIR'] = qpDir
    const range = {
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2026-12-30T23:59:59.999Z'),
    }

    const qpProjects = await parseAllSessions(range, 'qwenpaw')
    expect(qpProjects).toHaveLength(1)

    // Clone the real parsed project into an external OpenCode project with the exact same literal model ID at $0 (unpriced).
    const ocUnpricedProject = structuredClone(qpProjects[0]!)
    ocUnpricedProject.project = 'OpenCode Unpriced'
    ocUnpricedProject.projectPath = '/tmp/opencode-unpriced'
    const ocSession = ocUnpricedProject.sessions[0]!
    ocSession.sessionId = 'ses_oc_unpriced'
    ocSession.project = 'OpenCode Unpriced'
    for (const turn of ocSession.turns) {
      for (const call of turn.assistantCalls) {
        call.provider = 'opencode'
        call.costUSD = 0
        call.costBasis = 'unpriced'
        call.deduplicationKey = 'opencode:ses_oc_unpriced:msg_1'
      }
    }

    // 1. renderOverview: zero unpriced warning for QwenPaw local Ollama; warns for OpenCode literal ID at $0.
    const qpOverview = renderOverview(qpProjects, { label: 'Today', color: false })
    expect(qpOverview).toContain(literalId)
    expect(qpOverview).not.toContain('Unpriced')

    const ocOverview = renderOverview([ocUnpricedProject], { label: 'Today', color: false })
    expect(ocOverview).toContain('Unpriced')
    expect(ocOverview).toContain(literalId)

    // 2. exportJson & exportCsv: both orders keep QwenPaw unpriced=false and OpenCode unpriced=true.
    for (const [label, ordered] of [
      ['qwenpaw-first', [...qpProjects, ocUnpricedProject]],
      ['opencode-first', [ocUnpricedProject, ...qpProjects]],
    ] as const) {
      const jsonPath = join(workDir, `export-${label}.json`)
      await exportJson([{ label: 'Today', projects: ordered }], jsonPath)
      const exported = JSON.parse(await readFile(jsonPath, 'utf-8')) as {
        records: Array<{ provider: string; model: string; unpriced?: boolean }>
      }
      const qpRec = exported.records.find(r => r.provider === 'qwenpaw' && r.model === literalId)!
      const ocRec = exported.records.find(r => r.provider === 'opencode' && r.model === literalId)!
      expect(qpRec.unpriced, `${label} JSON qwenpaw`).toBeUndefined()
      expect(ocRec.unpriced, `${label} JSON opencode`).toBe(true)

      const csvDir = join(workDir, `export-${label}-csv`)
      await exportCsv([{ label: 'Today', projects: ordered }], csvDir)
      const csvLines = (await readFile(join(csvDir, 'records.csv'), 'utf-8')).trim().split('\n')
      const headers = csvLines[0]!.split(',')
      const provIdx = headers.indexOf('provider')
      const modelIdx = headers.indexOf('model')
      const unpricedIdx = headers.indexOf('unpriced')
      const parsedCsv = csvLines.slice(1).map(line => line.split(','))
      const qpCsv = parsedCsv.find(cols => cols[provIdx] === 'qwenpaw' && cols[modelIdx] === literalId)!
      const ocCsv = parsedCsv.find(cols => cols[provIdx] === 'opencode' && cols[modelIdx] === literalId)!
      expect(qpCsv[unpricedIdx], `${label} CSV qwenpaw`).toBe('')
      expect(ocCsv[unpricedIdx], `${label} CSV opencode`).toBe('true')
    }

    // 3. breakdown-block: QwenPaw local row has unpriced=undefined; OpenCode unpriced row has unpriced=true.
    const combined = [...qpProjects, ocUnpricedProject]
    const days = aggregateProjectsIntoDays(combined)
    const [models, work, audit] = await Promise.all([
      aggregateModels(combined, { minCostUSD: 0 }),
      aggregateModels(combined, { minCostUSD: 0, byActivity: true }),
      aggregateAudit(combined),
    ])
    const overviewBlock = buildOverviewBlock({
      period: {
        range: rangeOfDays('2026-12-29', '2026-12-29'),
        days,
        projects: combined,
        sessions: combined.reduce((s, p) => s + p.sessions.length, 0),
        dayProject: (_, stats) => stats.path ? { key: stats.path, name: stats.path } : undefined,
        liveProject: p => ({ key: p.projectPath, name: p.project }),
      },
      before: null,
      sessions: foldedSessionRows(combined),
      firstDay: '2026-12-29',
      firstUse: { model: new Map(), project: new Map(), tool: new Map(), work: new Map() },
      projectFilter: false,
      excludedTool: null,
      untraced: new Map(),
      toolNames: new Map([['qwenpaw', 'QwenPaw'], ['opencode', 'OpenCode']]),
      breakdown: { models, work, audit },
    })
    const qpBreakdown = overviewBlock.breakdown!.models.find(m => m.tool === 'qwenpaw')!
    const ocBreakdown = overviewBlock.breakdown!.models.find(m => m.tool === 'opencode')!
    expect(qpBreakdown.name).toBe(literalId)
    expect(qpBreakdown.unpriced).toBeUndefined()
    expect(ocBreakdown.unpriced).toBe(true)
  })
})

import type { Command } from 'commander'
import { localMinute } from '../format.js'
import { renderTable } from '../text-table.js'
import { defaultActionsDir, readRecords, shortId } from './journal.js'
import { DriftError, undoAction } from './undo.js'
import { buildActReportJson, computeActReport, renderActReport } from './report.js'

export function registerActCommands(program: Command): void {
  const act = program
    .command('act')
    .description('Review and undo changes codeburn has applied')

  act
    .command('list')
    .description('List applied actions, newest first')
    .option('--json', 'Output the full records as JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const records = (await readRecords(defaultActionsDir())).reverse()
        if (opts.json) {
          console.log(JSON.stringify(records, null, 2))
          return
        }
        if (records.length === 0) {
          console.log('No actions recorded yet.')
          return
        }
        const rows = records.map(r => [shortId(r.id), localMinute(r.at), r.description, r.status])
        console.log(renderTable(
          [{ header: 'ID' }, { header: 'When' }, { header: 'Description' }, { header: 'Status' }],
          rows,
        ))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exitCode = 1
      }
    })

  act
    .command('undo [id]')
    .description('Undo an action by id (8-char prefix accepted), or the most recent with --last')
    .option('--last', 'Undo the most recent action')
    .option('--force', 'Undo even if the target files changed since they were applied')
    .action(async (id: string | undefined, opts: { last?: boolean; force?: boolean }) => {
      if (!id && !opts.last) {
        console.error('Specify an action id or --last.')
        process.exitCode = 1
        return
      }
      try {
        const record = await undoAction(opts.last ? { last: true } : { id: id! }, { force: opts.force })
        console.log(`Undid ${shortId(record.id)}: ${record.description}`)
      } catch (err) {
        if (err instanceof DriftError) {
          console.error(err.message + ':')
          for (const f of err.drifted) console.error(`  ${f}`)
          console.error('Re-run with --force to undo anyway.')
        } else {
          console.error(err instanceof Error ? err.message : String(err))
        }
        process.exitCode = 1
      }
    })

  act
    .command('apply-model <project>')
    .description('Apply the model default recommendation for a project')
    .action(async (project: string) => {
      try {
        const { parseAllSessions, filterProjectsByName } = await import('../parser.js')
        const { recommendModelDefault, buildApplyModelDefaultPlan } = await import('./model-defaults.js')
        const { runAction } = await import('./apply.js')
        const chalk = (await import('chalk')).default

        const projects = filterProjectsByName(await parseAllSessions(), [project])
        const p = projects.find(({ projectPath }) => projectPath === project) ?? projects[0]
        if (!p) {
          console.error(`Project "${project}" not found in session history.`)
          process.exitCode = 1
          return
        }

        const recommendation = recommendModelDefault(p)
        if (!recommendation) {
          console.error(`No default model recommendation available for ${project} at this time.`)
          process.exitCode = 1
          return
        }

        const plan = await buildApplyModelDefaultPlan(recommendation)
        const record = await runAction(plan)

        console.log(`Applied default model ${chalk.green(recommendation.candidateModel)} for ${project}`)
        console.log(chalk.dim(`  Evidence: ${recommendation.candidateEditTurns} turns, ${(recommendation.candidateOneShotRate * 100).toFixed(1)}% one-shot, $${recommendation.candidateCostPerEdit.toFixed(3)}/edit`))
        console.log(chalk.dim(`  Undo anytime: codeburn act undo ${shortId(record.id)}`))
        console.log(chalk.dim(`  Per-session override: --model <name>`))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exitCode = 1
      }
    })

  act
    .command('set-retention <days>')
    .description('Set Claude Code transcript retention (cleanupPeriodDays) in settings.json; journaled, undo with act undo')
    .option('--yes', 'Apply even when retention gets shorter (Claude Code deletes older transcripts at its next start)')
    .action(async (daysArg: string, opts: { yes?: boolean }) => {
      try {
        const { buildClaudeRetentionPlan, resolveClaudeRetentionTarget, validateRetentionDays } = await import('./claude-retention.js')
        const { runAction } = await import('./apply.js')
        const chalk = (await import('chalk')).default
        const days = validateRetentionDays(Number(daysArg))
        const target = await resolveClaudeRetentionTarget()
        if (!target) {
          console.error('No writable Claude config directory found.')
          process.exitCode = 1
          return
        }
        const plan = await buildClaudeRetentionPlan(days, target, opts)
        const record = await runAction(plan)
        console.log(`Set cleanupPeriodDays to ${chalk.green(String(days))} in ${target.settingsPath}`)
        for (const skipped of target.skippedPaths) {
          console.log(chalk.dim(`  Not changed (separate config dir): ${skipped}`))
        }
        console.log(chalk.dim(plan.shortenedFrom === null
          ? `  Undo anytime: codeburn act undo ${shortId(record.id)}`
          : `  Undo restores the setting, not transcripts already deleted: codeburn act undo ${shortId(record.id)}`))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exitCode = 1
      }
    })

  act
    .command('clear-retention')
    .description('Remove cleanupPeriodDays from settings.json, back to the default retention; journaled, undo with act undo')
    .option('--yes', 'Apply even when retention gets shorter (Claude Code deletes older transcripts at its next start)')
    .action(async (opts: { yes?: boolean }) => {
      try {
        const { buildClaudeRetentionPlan, resolveClaudeRetentionTarget } = await import('./claude-retention.js')
        const { runAction } = await import('./apply.js')
        const chalk = (await import('chalk')).default
        const target = await resolveClaudeRetentionTarget()
        if (!target) {
          console.error('No writable Claude config directory found.')
          process.exitCode = 1
          return
        }
        const plan = await buildClaudeRetentionPlan(null, target, opts)
        const record = await runAction(plan)
        console.log(`Removed cleanupPeriodDays from ${target.settingsPath} (default retention applies)`)
        for (const skipped of target.skippedPaths) {
          console.log(chalk.dim(`  Not changed (separate config dir): ${skipped}`))
        }
        console.log(chalk.dim(plan.shortenedFrom === null
          ? `  Undo anytime: codeburn act undo ${shortId(record.id)}`
          : `  Undo restores the setting, not transcripts already deleted: codeburn act undo ${shortId(record.id)}`))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exitCode = 1
      }
    })

  act
    .command('report')
    .description('Realized vs estimated savings for applied actions older than 3 days')
    .option('--json', 'Output the realized report as JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const report = await computeActReport()
        if (opts.json) {
          console.log(JSON.stringify(buildActReportJson(report), null, 2))
          return
        }
        console.log(renderActReport(report))
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exitCode = 1
      }
    })
}

/// What only the full report of a period says. It comes a little after the rest.

import type { Usage } from './period.js'

export type ReportView = {
  shell: Usage[]
  /// What the code was written in. Only Cursor says so.
  languages: Usage[]
  tips: string[]
  /// Tokens a second by model, the wait for the first one included.
  speed: ReadonlyMap<string, number>
  /// By the key of a project: the tokens a session there starts with, before the first prompt.
  overhead: ReadonlyMap<string, number>
}

type Report = {
  shellCommands: Usage[]
  tools: Usage[]
  coachingNotes?: string[]
  models: Array<{ name: string; tokensPerSecond?: number | null }>
  projects: Array<{ path: string; contextTokens?: number }>
}

const LANGUAGE = 'lang:'

export function reportView(answer: unknown): ReportView {
  const { shellCommands, tools, coachingNotes, models, projects } = answer as Report
  return {
    shell: shellCommands,
    languages: tools.flatMap(({ name, calls }) => name.startsWith(LANGUAGE) ? [{ name: name.slice(LANGUAGE.length), calls }] : []),
    tips: coachingNotes ?? [],
    speed: new Map(models.flatMap(({ name, tokensPerSecond: speed }): Array<[string, number]> => speed ? [[name, speed]] : [])),
    overhead: new Map(projects.flatMap(({ path, contextTokens: tokens }): Array<[string, number]> => tokens ? [[path, tokens]] : [])),
  }
}

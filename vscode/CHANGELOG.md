# Changelog

## 1.0.5

- Bundles CodeBurn CLI 0.10.0.
- The dashboard has the pages of the new desktop app: Today, Overview, Breakdown, Sessions, Pull requests, Optimize, Compare, Results and Plans. Each says in a sentence what the numbers mean.
- A session opens step by step with the reasons for its cost, also for Codex and Grok Build.
- Cursor, Cursor Agent and Grok Build are one tool, Grok Build.
- The first start after this update reads your session history once more, and past days can change.

## 1.0.4

- Bundles CodeBurn CLI 0.9.29.
- New CodeBurn logo on the extension icon and the activity bar and tab icons.
- Bundled model prices are refreshed, so newer models no longer cost $0 offline.

## 1.0.3

- Bundles CodeBurn CLI 0.9.28.
- CodeBurn needs Node.js 22.15 or newer; on older Node the extension reports its runtime as too old.
- The session view in the dashboard has three screens: Inspect shows a prompt as request cards, Agents shows each subagent's lifecycle and cost, and Story tells a prompt in plain sentences.
- Copilot agent requests in VS Code chat count every model call, and Copilot OTel spans no longer bill cached tokens twice.
- Bundled model prices follow new rules: an upstream reshuffle no longer reprices a model, and a model is never priced from a different version.

## 1.0.2

- Bundles CodeBurn CLI 0.9.27.

## 1.0.1

- Bundles CodeBurn CLI 0.9.26: more accurate numbers across tools, Amp and Command Code, and the pull request details.
- Headline totals carry `~` when more than 1% of the figure is estimated.

## 1.0.0

First release of the CodeBurn extension for VS Code and its forks.

- Status bar item with today's spend, `~` for partly estimated figures, and a tooltip with the week, the month, this workspace, the top model and plan quotas.
- Activity bar summary: this workspace, all projects, top projects and models, quota bars, Optimize findings.
- The full desktop dashboard in an editor tab, scoped to the current workspace or to all projects.
- Commands: Open Dashboard, Refresh, Show Today, Show This Workspace, Show All Projects, Open Optimize, Copy Summary, Open Settings, Star on GitHub.
- Settings for the default period, refresh interval, status bar format, currency, provider, quota providers and Node.js path.
- Follows the editor's theme (light, dark, high contrast) and display language (six languages).
- Bundles CodeBurn CLI 0.9.25; no telemetry. The extension keeps its own version, and Settings shows the CLI version next to it.

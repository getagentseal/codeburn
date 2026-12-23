# Plans and provider quota

## Plans

```bash
codeburn plan set claude-max                                  # $200/month
codeburn plan set claude-pro                                  # $20/month
codeburn plan set cursor-pro                                  # $20/month
codeburn plan set copilot-pro                                 # 1500 AI Credits ($15 equivalent)
codeburn plan set google-ai-pro                               # $19.99/month, Antigravity usage
codeburn plan set custom --monthly-usd 200 --provider codex   # ChatGPT Pro-style custom plan
codeburn plan set custom --credits 20000 --provider copilot   # org Copilot allotment
codeburn plan reset --provider codex                          # remove one provider plan
codeburn plan set none                                        # disable plan view
codeburn plan                                                 # show configured plans
codeburn plan reset                                           # remove plan config
```

Subscription tracking for Claude Pro, Claude Max, Cursor Pro, Copilot (AI credits), and custom provider plans. Plans are stored per provider, so you can track Claude and Codex/Cursor subscriptions at the same time. Grok Build has two subscriptions, Cursor Pro for the desktop app and SuperGrok for the `grok` command line, and each counts only its own usage; the dashboard shows one overage line per active provider plan. A legacy/custom `all` plan remains a single aggregate plan and is replaced when you add a provider-specific plan, avoiding double-counted overage rows. Existing single-plan config is still read as a fallback. USD presets use publicly stated plan prices (as of April 2026). Copilot presets use official individual AI-credit allotments (Pro 1,500 / Pro+ 7,000 / Max 20,000; fetched 2026-08-23) — not the $10 / $39 / $100 sticker prices — and spend is `total_nano_aiu / 1e9`, never token-priced USD. Google presets (`google-ai-pro` $19.99, `google-ai-ultra-5x` $99.99, `google-ai-ultra-20x` $199.99; US prices fetched 2026-10-07) count Antigravity usage only, since Gemini CLI no longer signs in with these plans.

## Provider quota

`codeburn quota` reads how much of each provider's plan you have already spent, from the credentials the tools themselves keep on this machine. Claude, Codex, Gemini, GitHub Copilot and Kimi are read from their own signed-in sessions; Antigravity is read from its local language server or, when that gives no reading, from `agy usage`, which CodeBurn starts at most once every five minutes.

```bash
codeburn quota               # table of every provider and its windows
codeburn quota --format json # machine-readable, pipe to jq
codeburn quota --provider codex # one provider only
```

Providers you are not signed in to are listed with `available: false` and no error. Reads run in parallel with a short per-provider timeout, and the command always exits 0 so a status bar or tray can poll it safely.

```json
{
  "providers": [
    {
      "id": "claude",
      "name": "Claude",
      "available": true,
      "plan": "Max 20x",
      "windows": [{ "label": "Weekly", "usedPct": 42.5, "resetsAt": "2026-09-08T12:00:00.000Z" }]
    }
  ]
}
```


### Limit history in the desktop app

A provider only says how much of a limit is used right now, so the desktop app keeps its own history. While the app is open it reads the limits every 30 minutes, with or without a window, and saves how much was used, since when, and when the limit resets. The first read comes a minute after the start.

- Readings older than 90 days are dropped, a few hours of them at a time, so that a computer clock that is wrong for a while cannot empty the history. The history is one file, `limit-history.json`, in the desktop app's own data folder, readable only by you. It is never sent anywhere.
- A tool turned off under Settings > Plans is not read. Nor is one that asked CodeBurn to wait.
- These reads never open the macOS Keychain and never renew a login. A login that only the Keychain holds, which is usual for Claude on a Mac, is held in memory after you refresh the Plans page, so its limits are recorded from then on. Only these reads use it, and it is never written to disk. The app drops it when it quits, when the login expires, usually after some hours, when the service refuses it, when you sign in to another account, and when you turn Claude off. After that, refresh the Plans page once more.
- Each reading says which plan it was taken on, when the tool names one, so a jump after a change of plan can be explained. Claude's plan comes from its saved login, so a change shows only once that login is renewed and, on a Mac, you have refreshed the Plans page.
- Accounts are told apart by a hash, and named by the email or user name the tool gives, so you can see whose limit it is. For Claude that includes the organization, and for Copilot the host when it is not github.com. A tool that names nobody stays unnamed. Grok Bot's is the email the Cursor app is signed in with. Account ids and tokens are not saved. Logins that do not say whose they are share one history per tool; in the Snap package that includes Claude.
- Time the app was closed or the computer slept stays a gap. A file that is missing or damaged means no history, not zero use. A damaged file is kept beside it as `limit-history.json.damaged` until you delete it.

## Claude accounts

If you switch between Claude identities on one machine (a personal plan and a work login, or one login moving between a personal and a team organization), codeburn can split Claude usage by the one that was signed in. An identity is one account in one organization (or the account alone when Claude reports no organization), labelled with the organization name; accounts that would share a label get the first 4 hex characters of their account hash appended.

Claude Code transcripts do not record which account wrote them. What exists is a live snapshot: the account currently signed in to each Claude config directory (`oauthAccount` in its `.claude.json`). So every time codeburn reads sessions (CLI, menubar or desktop refresh), it reads that snapshot and appends a line to `~/.config/codeburn/identity-log.v1.json` when the account or organization differs from the last line for that config directory. The line holds the first 12 hex characters of the sha256 of the account and organization ids, the organization name as the default label, the time, and the config directory. Raw ids, emails and tokens are never written, and the log never leaves the machine: sync and sharing do not send it.

Each Claude call belongs to the identity of the last observation at or before it, in its own config directory, so a session that switched account with `/login` is split between them in the totals per identity. Per-session views (`sessions`, the export column, `--identity`) use the identity at the session's first message. That is as precise as the observations:

- A switch is dated to when codeburn next observed it, not to the moment you logged in. Sessions started in that gap go to the identity observed before.
- Sessions started before codeburn first observed an identity are `unattributed`, and stay that way.
- A config directory without a signed-in account (an API key user) records nothing, so its sessions stay with the last identity observed there, or `unattributed`.

With one identity nothing changes anywhere. Once codeburn has seen two or more, `codeburn report --format json` carries `identities`, `codeburn sessions --format json` an `identity` per row and `codeburn export` a last `identity` column, whatever the period or filter. The report dashboard panel and the desktop Overview card and Sessions filter appear when the period itself holds two or more.

```bash
codeburn identity list                        # observations, and sessions and cost per identity
codeburn identity-label 3f2a9c1d0b7e work     # rename an identity locally
codeburn report --format json --identity work # one identity only (label or hash)
codeburn sessions --identity unattributed
```

# Goose

Block's Goose CLI.

- **Source:** `src/providers/goose.ts`
- **Loading:** lazy (`src/providers/index.ts:29-42`)
- **Test:** `tests/providers/goose.test.ts`

## Where it reads from

A SQLite database. Path resolution honors `XDG_DATA_HOME` and a `GOOSE_PATH_ROOT` override:

| Platform | Default path |
|---|---|
| macOS / Linux | `~/.local/share/goose/sessions/sessions.db` |
| Windows | `%APPDATA%/Block/goose/sessions/sessions.db` |

See `goose.ts:52-62`.

## Storage format

SQLite.

## Caching

None.

## Deduplication

Per ledger row (`goose:<sessionId>:ledger:<rowId>`) on schema-15+ databases;
per `sessionId` on the session-total fallback path.

## Quirks

- Source paths are encoded as `<dbPath>:<sessionId>` so a single db can yield many session sources. The discovery code splits on the last colon (`goose.ts:148-150`).
- Tool inventory comes from the `messages` table queried with `LIKE '%toolRequest%'` (`goose.ts:90`). This will miss tools whose payloads are encoded differently in a future Goose version.
- Since Goose 1.42.0 (schema 15) the database carries a `usage_ledger` table with one row per model call. When it exists, each row yields one call at its own `created_timestamp`, so multi-day sessions spread across days instead of landing whole on `updated_at`. `input_tokens` is inclusive (cache reads and writes are subsets), so plain input is `input - cache_read - cache_write`. A recorded `cost` is kept as billing-derived (`provider_reported` and `carried_forward` rows; `estimated` rows stay flagged estimated); rows without one are priced from tokens. The `carried_forward` catch-up row holds pre-ledger totals with no model and takes the session's current model. Tool attribution rides the first call only, since ledger rows carry no tool data. Databases without the table (or with an empty ledger) keep the session-total path from `accumulated_input_tokens`/`accumulated_output_tokens`. No estimation.

## When fixing a bug here

1. Add a fixture-based test before changing logic. `tests/providers/goose.test.ts` does not exist yet; create it and use a small SQLite file under `tests/fixtures/goose/`.
2. If the bug is "no sessions", check `XDG_DATA_HOME` and `GOOSE_PATH_ROOT` first; users on non-default Linux setups will not match the default path.
3. The `LIKE '%toolRequest%'` query is fragile. If Goose changes the message envelope, this is where it will break.

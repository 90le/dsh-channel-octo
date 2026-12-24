# Architecture — DSH Channel Octo v1.0.0

## Layered Overview

```mermaid
flowchart LR
  subgraph Octo["Octo Platform (Official / Self-hosted)"]
    IM["Octo IM (WuKong WS + Bot REST)"]
    ECO["Octo Ecosystem (Docs / Drive / HTML / Loop / Mail / Speech)"]
  end

  subgraph Plugin["dsh-channel-octo (DSH Web Native Plugin)"]
    T["Transport & Resilience\nocto.js / wukong.js / api-errors.js (WAF 403)"]
    W["Worker Engine\nworker/* (commands, inbound, execution, delivery, recovery)"]
    UX["UX & Safety\nim-controls / channel-overrides / context-budget / progress*"]
    S["Persistence\nstore/* + migrations.js (SQLite v1.0.0)"]
    OPS["Ops & Eco\ndoctor / review-queue / proactive-push / eco-cli"]
    UI["Web API & Modular UI\nweb.js + *-view.js"]
  end

  subgraph DSH["DeepSeek Harness Web Host"]
    H["Native Sessions, Models, Presets, Tools, Approvals, Vault"]
    CLI["Host octo-cli (no Bot token shared)"]
  end

  IM <--> T
  T <--> W
  W <--> UX
  W <--> S
  W <--> H
  OPS -.monitors.-> S
  OPS -.diagnoses.-> T
  UI <--> OPS
  OPS -.orchestrates.-> CLI
  CLI <--> ECO
```

## Submodule Breakdown (DAG-Clean, Zero Cycles)

`test/architecture-dag.test.js` enforces zero static import cycles across `src/**/*.js`.

- **`src/octo-primitives.js`**: Pure leaf module exporting `decimalId`, `channelSequence`, `permitsRoute` (re-exported by `src/octo.js`).
- **`src/channel-api.js`** (facade) → `src/channel-api/`:
  - `index.js` — `ChannelApi` class & dispatch router
  - `shared.js` — validation, redaction, error helpers
  - `groups.js` — group info, members, rules, mentions
  - `threads.js` — thread lifecycle & rules
  - `messages.js` — history, search, authorized search, target delivery, rich text
  - `webhooks.js` — incoming webhook list/deliveries/mutations/tests
  - `cards.js` — display cards, registry cards, revision cleanup
  - `voice.js` — voice context read/update/delete
- **`src/worker.js`** (facade) → `src/worker/`:
  - `index.js` — `Worker` class & `CLOSE_DEADLINE_MS = 4000`
  - `commands.js` — live `/status`, `/rules`, `/tools`, `/model [arg]`, `/help`, `/new`, `/stop`
  - `inbound.js` — admission, WS/event intake, steering, opt-in `autoTranscribeVoice`
  - `execution.js` — DSH turn execution, subagent continuation, `turnSnapshot`
  - `delivery.js` — replies, files, rich text, progress card finalization
  - `recovery.js` — event & directory offline recovery, ACK retries
- **`src/store.js`** (facade) → `src/store/`:
  - `index.js` — `Store` class facade
  - `schema.js` — idempotent SQLite schema (`schema_version = '1.0.0'`, `migration_history`, `channel_overrides`, `proactive_routes`, jobs, conversations, inbox/recovery tables)
  - `jobs.js` — job queue, dedup, `review` queue helpers
  - `conversations.js` — native session mapping & history
  - `recovery.js` — event & directory cursors, ACK queues, deferred forms
  - `proactive.js` — per-channel overrides & proactive push routes

## Key Engineering Mechanisms

1. **WAF 403 Elastic Fallback**: `isWafBlocked(error)` in `src/api-errors.js` uses a `WeakMap` to distinguish HTTP 403 with non-official/HTML responses from official JSON `err.server.*` rejections. On WAF 403, `src/progress.js` degrades `compact → display → typing` without looping or aborting the reply.
2. **Frame Fingerprint Deduplication**: `src/progress.js` hashes each rendered progress card frame with SHA-256 and skips redundant `editProgress` calls before the 5-second refresh tick.
3. **Frozen Context Budget**: `src/context-budget.js` budgets non-body context by priority (`rules > currentQuote > soul > groupHistory > attachmentPreview`) and emits a deeply frozen `buildTurnSnapshot()` passed into `DshHost.run()`.
4. **Versioned Migrations**: `src/migrations.js` handles `0.26.18 → 1.0.0` config & SQLite upgrades with automatic timestamped backups (`VACUUM INTO` fallback) and rollback on error.
5. **Graceful 4s Shutdown**: `CLOSE_DEADLINE_MS = 4000` is shared across `Accounts.dispose()` and `Worker` drains so terminal progress edits and ACKs finish cleanly without hanging restarts.

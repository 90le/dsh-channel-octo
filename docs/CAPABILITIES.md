# Capabilities & Boundaries — v1.0.0

## Bot Kinds

| Capability | User Bot (`bf_`) | App Bot (`app_`) |
|---|---|---|
| Direct messages (DM) | Supported (allowlist or Octo friends/owner) | Supported (server-managed authorized DM only) |
| Groups & threads | Supported (allowlist or joined, `@Bot` or Octo ambient) | Not supported by Octo Bot API |
| Channel API operations | 66+ operations (`src/channel-api/`) | 15 DM-scoped operations |
| Native command menu publish | Supported | Not supported by Octo API |
| `autoTranscribeVoice` (opt-in) | Supported (with `allowFiles: true`) | Not supported |
| Progress cards, forms, questions, approvals | Supported | Supported (DM) |

## Core v1.0.0 Features

- **Progress cards & WAF resilience**: Three expansion modes (`collapsed` / `list` / `all`), 0.23/0.24 tool Chinese labels, sanitized parameter summaries (relative filename, result count, HTTP status only), SHA-256 frame fingerprint dedup, and WAF 403 elastic fallback (`compact → display → typing`).
- **Live slash command console** (`src/im-controls.js`, `src/worker/commands.js`):
  - `/help` — Show available commands
  - `/status` — Live Bot identity, transport, model/preset/cwd, active/queued counts, recovery & WAF status
  - `/rules` — Current channel effective rules source (`independent` / `inherited`) & length summary
  - `/tools` — Current session effective permission level, `toolScope`, and mounted tool count
  - `/model [arg]` — Inspect current model/preset, or set a validated per-channel override (authorized operator/owner only)
  - `/new` — Start a new native DSH session
  - `/stop` — Cancel the caller's active turn in this channel (bypasses queue)
  - Multi-segment POSIX absolute paths (e.g. `/srv/project/AGENTS.md ...`) pass through as ordinary text.
- **Per-channel overrides** (`src/channel-overrides.js`): Override `provider`, `model`, `reasoningEffort`, `agentPreset`, `soul`, `progressExpansion`, `autoTranscribeVoice`, `timeoutMs`, and `threadRuleMode` per `channel_id`. Strictly clamped to account `hostPermissions` and `toolScope`.
- **Context budget & frozen snapshot** (`src/context-budget.js`): Priority truncation (`rules > currentQuote > soul > groupHistory > attachmentPreview`) with deeply frozen `buildTurnSnapshot()`.
- **Opt-in voice auto-transcription**: Disabled by default (`autoTranscribeVoice: false`). When enabled on User Bot with `allowFiles: true`, inbound voice messages are transcribed before entering the model; failures fall back gracefully without blocking the turn.
- **Controlled proactive push** (`src/proactive-push.js`): Explicitly registered routes only, with rate limits, quiet hours, idempotency-key deduplication, and live permission checks before send.
- **Doctor panel** (`src/doctor.js`, `src/doctor-view.js`): Strictly read-only green/yellow/red diagnostics for Bot identity, transport, card/WAF health, media origins, SQLite stats, workspace, and model readiness.
- **Review queue & backup** (`src/review-queue.js`, `src/review-view.js`): Sanitized `review` task viewer, dismiss/archive, manual requeue **only** for explicitly unexecuted jobs (`attempts === 0`, no `result_id`), redacted config export/import, and pre-upgrade idle check + atomic SQLite backup.
- **Octo CLI eco workbench** (`src/eco-cli.js`, `src/eco-view.js`): Read-only `octo-cli` detector (zero credential reads) and `SKILL.md` / `AGENTS.md` snippet generator for Docs, Drive, HTML, Loop, Mail, Marketplace, and Messaging.

## Known Octo Server Boundaries

These require Octo Server APIs that do not exist for Bot tokens (we do not spoof user sessions):

- Thread rename, manual unarchive, clearing thread rules via Bot `PUT` (empty body rejected)
- Message reactions, pins, message delete/recall, reading card revision history
- Native Bearer token-by-token text streaming (progress cards + final text are used instead)
- Arbitrary interactive Registry templates beyond what the deployment publishes
- Global un-scoped chat discovery or user-impersonation without explicit OBO grants and contract verification

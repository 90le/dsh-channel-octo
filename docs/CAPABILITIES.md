# Capabilities & Boundaries — v3.0.0

## Bot Kinds

| Capability | User Bot (`bf_`) | App Bot (`app_`) |
|---|---|---|
| Direct messages (DM) | Supported (allowlist or Octo friends/owner) | Supported (server-managed authorized DM only) |
| Groups & threads | Supported (allowlist or joined, `@Bot` or Octo ambient) | Not supported by Octo Bot API |
| Channel API operations | Declarative registry (`src/infra/channel-api/`) | Authorized DM-scoped subset only |
| Native command menu publish | Supported | Not supported by Octo API |
| `autoTranscribeVoice` (opt-in) | Supported (with `allowFiles: true`) | Not supported |
| Progress cards, questions, approvals | Supported | Supported (DM) |

## Incoming messages during a turn

- **Queue** is the default. The route runs each request separately in order. Shared progress cards do not merge replies.
- **Steer** accepts up to four plain-text follow-ups from the same sender and route. During an eligible model stream, the plugin first submits the revision to the native inbox, then cancels the obsolete generation and wakes the same agent. DSH opens a new turn in the same session. The Octo task, deadline, execution slot and progress card remain the same. Each input retains its own inbox ID, access check and read receipt. Confirmed inputs share the final reply receipt.
- **Interruption boundaries**. Only a plugin-owned writer can be interrupted. A borrowed Web writer, a stream that has already finished, tools, child tasks, pending background jobs and unsupported host capabilities retain normal next-step steering. Actions already performed are never undone. The provider may omit usage for interrupted attempts.
- Steering requires a running host turn with native steering support. Earlier queued work, a different sender, quotes, attachments, ambient messages and slash commands stay on their existing paths. Questions, approvals and `/stop` keep their dedicated handling. Inputs that cannot be steered before reservation stay queued.
- A reserved message that cannot be confirmed goes to review with its turn. It must not be automatically sent again. Stopping before delivery stops the associated inputs together.

## Core v3.0.0 Features

- **Progress cards & WAF resilience**: Three expansion modes (`collapsed` / `list` / `all`), concise running label (`正在处理`), SHA-256 frame fingerprint dedup, and WAF 403 elastic fallback (`compact → display → typing`). Official JSON 403s always fail closed.
- **8 safe slash commands** (`src/core/policy/commands.ts`, `src/app/turn-runner.ts`):
  - `/help` — Show available commands
  - `/status` — Live Bot identity, transport, model/preset/cwd, active/queued counts, recovery & WAF status
  - `/rules` — Current channel effective rules source (`independent` / `inherited`) & length summary
  - `/tools` — Current session effective permission level, `toolScope`, and mounted tool count
  - `/model [arg]` — Inspect current model/preset, or set a validated per-channel override (owner/operator only)
  - `/new` — Open a **clean** fresh native DSH session (no handoff summary)
  - `/compact` — Invoke DSH native session compaction (`compactManual` / `compactIfNeeded`)
  - `/stop` — Cancel the caller's active turn in this channel (bypasses queue)
  - Multi-segment POSIX absolute paths pass through as ordinary text.
- **Per-channel overrides** (`src/core/policy/overrides.ts`, `runtime.sqlite`): Override `provider`, `model`, `reasoningEffort`, `agentPreset`, `soul`, `progressExpansion`, `autoTranscribeVoice`, `timeoutMs`, and `threadRuleMode` per `channel_id`. Structurally forbids widening `permission`, `hostPermissions`, `toolScope`, `allowedUids`, `senderPolicy`, or `channelPolicy`.
- **Rich media (type 14)**: `composeRichMediaPlan()` combines multi-image + text replies automatically inside Octo's payload budget.
- **Opt-in voice auto-transcription**: Disabled by default (`autoTranscribeVoice: false`). Transcribes inbound voice messages on User Bot with `allowFiles: true`, falling back to DSH host STT when configured.
- **Durable proactive push** (`src/app/proactive-service.ts`, `registry.sqlite`): Explicit route registration, sliding-window rate limits, quiet hours, 24h idempotency keys, and in-flight claims persisted in SQLite across restarts.
- **Doctor, Review Queue & Backups** (`src/app/ops-service.ts`): Read-only health checks reporting real card/WAF status; sanitized review queue (requeue strictly only when `attempts === 0 && !result_id`); redacted config export/import; idle check + atomic `VACUUM INTO` backups.
- **Octo CLI eco workbench** (`src/infra/eco/eco-cli.ts`): 60s cached `octo-cli` detector (no-shell `execFile`, zero credential reads), GitHub SHA-256 verified installer/updater, and multi-workspace atomic `AGENTS.md` sync.

## Removed in v3.0.0

To keep the codebase lean, auditable, and strictly DSH-native, the following legacy features were intentionally removed:
- Incoming Webhook management & in-chat Webhook approval flow
- OBO user-impersonation send & deferred multi-turn forms
- `/new` handoff summaries (`handoff-summary`)
- `eco-cards`, `assistants` dual-track model, `octo-text` preset, and DSH `0.2.x` compatibility hacks

## Known Octo Server Boundaries

- Thread rename, manual unarchive, clearing thread rules via Bot `PUT` (empty body rejected)
- Message reactions, pins, message delete/recall, reading card revision history
- Native Bearer token-by-token text streaming (progress cards + final text are used instead)
- Arbitrary interactive Registry templates beyond what the deployment publishes

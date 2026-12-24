# AGENTS.md — DSH Channel Octo

> Single source of truth for AI coding agents and human developers working on `dsh-channel-octo` (`v1.9.0`).

## Mission & Positioning

`dsh-channel-octo` is a **native DeepSeek Harness (DSH) Web channel plugin** that connects **Octo IM** to **DSH Agent**.

- **Host reference**: DeepSeek Harness (DSH Web `>=0.2.1-rc.5`, Node.js `24` or `26`).
- **Channel target**: Octo IM (official `https://im.deepminer.com.cn/api` and self-hosted HTTPS deployments).
- **Hard boundary**: **Preserve DSH-native UX. Never re-implement official Octo repositories** (`octo-server`, `octo-cli`, `octo-channel-gateway`, `octo-runtime`). For non-IM Octo domains (Docs, Drive, HTML, Loop, Mail, Marketplace), orchestrate the host environment's `octo-cli` via `src/eco-cli.js` and workspace Skills.

## Module Map (`src/`)

| Area | Entry / Files | Responsibility |
|---|---|---|
| Plugin entry | `src/index.js`, `src/config.js` | Cordis plugin registration, config validation, official/self-hosted API & media origins |
| Account lifecycle | `src/accounts.js` | Multi-bot management, credential vault refs, 4s shutdown deadline, ops APIs (`doctor`, `reviews`, `exportConfig`, `importConfig`, `upgradeCheck`, `proactivePush`, `ecoCliStatus`) |
| DSH host bridge | `src/dsh.js`, `src/dsh-media.js`, `src/workspace-instructions.js` | Native sessions, DSH default/native presets (no custom `octo-text`), `AGENTS.md`/`SOUL.md`, scoped tools, `ctx.compaction`, STT fallback, `buildTurnSnapshot`, Web vs Octo isolation |
| Octo protocol | `src/octo-primitives.js`, `src/octo.js`, `src/wukong.js`, `src/realtime.js`, `src/api-errors.js` | Pure ID/route primitives (leaf), REST/WuKong WS client, WeakMap-branded error & WAF 403 detection |
| Channel API | `src/channel-api.js` → `src/channel-api/{index,shared,groups,threads,messages,webhooks,cards,voice}.js` | 66+ User Bot ops (15 App Bot DM ops); top-level facade re-exports unchanged |
| Worker engine | `src/worker.js` → `src/worker/{index,commands,delivery,inbound,execution,recovery}.js` | Queued/parallel turn execution (1–8), live commands, opt-in voice auto-transcribe, delivery, recovery, `CLOSE_DEADLINE_MS = 4000` |
| Persistence | `src/store.js` → `src/store/{index,schema,jobs,conversations,recovery,proactive}.js`, `src/migrations.js` | SQLite WAL state (`synchronous=NORMAL`, LRU prepared statement cache), schema v1.0.0, idempotent migrations with atomic backup & rollback |
| UX & safety | `src/im-controls.js`, `src/bot-commands.js`, `src/channel-overrides.js`, `src/context-budget.js`, `src/telemetry.js` | Safe slash commands (`/help`, `/status`, `/new`, `/stop`, `/compact`, `/rules`, `/tools`, `/model`), permission-clamped per-channel overrides, priority context budget & frozen turn snapshot, rolling 24h in-memory telemetry |
| Progress & cards | `src/progress.js`, `src/progress-events.js`, `src/progress-timeline.js`, `src/card-schema.js`, `src/display-card.js`, `src/registry-cards.js`, `src/octo-cards.js`, `src/eco-cards.js`, `src/handoff-summary.js`, `src/questions.js`, `src/approval.js`, `src/deferred-forms.js` | Elastic WAF 403 fallback (`compact → display → typing`), shared card schema leaf, eco-CLI result cards, `/new` handoff summaries, tool labels, frame dedup, interactive cards/forms/approvals |
| Ecosystem & ops | `src/eco-cli.js`, `src/io-utils.js`, `src/proactive-push.js`, `src/doctor.js`, `src/review-queue.js` | One-click SHA-256 verified GitHub `octo-cli` installer & detector, pure-Node tar.gz & atomic IO helpers, proactive push bridge, doctor, review queue |
| Web & UI | `src/web.js`, `src/ui-kit.js`, `src/client.js`, `src/studio-view.js`, `src/account-view.js`, `src/account-editor.js`, `src/workspace-instructions-view.js`, `src/overrides-view.js`, `src/proactive-view.js`, `src/ops-view.js`, `src/webhook-view.js`, `src/webhook-chat-view.js`, `src/doctor-view.js`, `src/review-view.js`, `src/eco-view.js` | Authenticated `/api/dsh-channel-octo/*` declarative routes + SSE `/events` + ETag/304, shared `ui-kit.js` design system, sidebar `Octo 工作台` (`main` + `sidebar.panellist`) & 4-tab Settings fallback |

## Non-Negotiable Invariants

1. **Zero circular dependencies**: `test/architecture-dag.test.js` must pass with 0 cycles. Keep pure helpers in leaf modules (e.g., `src/octo-primitives.js`).
2. **Default-safe & permission-clamped**: New auto-behaviors (`autoTranscribeVoice`, `proactiveRoutes`, `/model` overrides) are opt-in. Per-channel overrides in `src/channel-overrides.js` can **never** widen `hostPermissions` or `toolScope` beyond the account ceiling.
3. **Zero secret leaks**: Never log, export, echo, or pass Bot tokens/API keys to models, error strings, `eco-cli`, telemetry, or config exports. All `/api/dsh-channel-octo/*` management routes must enforce `connection.requestRejection` / `connection.admit` / `peer`, `trustedEditor`, and `Cache-Control: no-store`.
4. **WAF 403 vs business 403**: Only non-official/HTML HTTP 403 responses (not matching `officialApiErrorCode`) trigger `isWafBlocked` card fallback (`compact → display → typing`). Official JSON `err.server.*` 403s must still fail closed.
5. **No ambiguous replay**: `src/review-queue.js` only allows manual requeue for explicitly unexecuted jobs (`attempts === 0`, no `result_id`). Never auto-replay uncertain sends.
6. **Bot kind isolation**: User Bot (`bf_`) supports DM, group, and thread; App Bot (`app_`) is authorized DM-only with exact-message Space checks and no native command menu API.

## Standard Verification Commands

```sh
node --test test/architecture-dag.test.js
npm test
npm pack --dry-run
```

## Documentation Index

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — System layers, submodule boundaries, SQLite schema & migrations, shutdown contract
- [docs/DSH-HOST-CONTRACT.md](docs/DSH-HOST-CONTRACT.md) — DSH Web injected services, `AGENTS.md`/`SOUL.md` loading, turn isolation, IM Connect coexistence
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) — v1.0.0 feature & boundary matrix (User Bot vs App Bot, commands, overrides, ops, server gaps)
- [docs/OCTO-ECOSYSTEM.md](docs/OCTO-ECOSYSTEM.md) — Octo platform repo map (`octo-channel-gateway`, `octo-runtime`, `octo-cli`, `octo-server`, standalone channels)
- Workspace rules & skills: `.agent/rules/` and `.agent/skills/`

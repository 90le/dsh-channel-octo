# AGENTS.md — DSH Channel Octo

> Single source of truth for AI coding agents and human developers working on `dsh-channel-octo` (`v3.0.0`).

## Mission & Positioning

`dsh-channel-octo` is a **native DeepSeek Harness (DSH) Web channel plugin** that connects **Octo IM** to **DSH Agent**.

- **Host reference**: DeepSeek Harness (DSH Web `>=0.3.0`, including `0.4.x+`, Node.js `24` or `26`).
- **Channel target**: Octo IM (official `https://im.deepminer.com.cn/api` and self-hosted HTTPS deployments).
- **Runtime dependencies**: strictly `mdast-util-from-markdown` and `ws` (plus Node built-ins `node:sqlite`, `node:http`, `node:crypto`).
- **Hard boundary**: **Preserve DSH-native UX. Never re-implement official Octo repositories** (`octo-server`, `octo-cli`, `octo-channel-gateway`, `octo-runtime`). For non-IM Octo domains (Docs, Drive, HTML, Loop, Mail, Marketplace), orchestrate the host environment's `octo-cli` via `src/infra/eco/eco-cli.ts` and workspace Skills.

## Architecture (`src/` — Strict TypeScript + React TSX)

| Layer | Path | Responsibility |
|---|---|---|
| Entry | `src/index.ts` | Cordis plugin entry (`dist/server/index.js`): wires `BotSupervisor` + `registerWeb`, handles `api-session/removed`, `CLOSE_DEADLINE_MS = 4000` graceful shutdown |
| Contracts | `src/contracts/` | Portable zero-dependency schemas & DTOs (`config`, `octo`, `api`, `events`, `host`, `schema`), compiled to `dist/contracts/index.js` |
| Domain Core | `src/core/` | Pure I/O-free logic: primitives, FSMs (`AccountFSM`, `JobFSM`, `DshTurnFSM`), AdaptiveCard AST / WAF 403 elastic fallback / progress / display, policy (privilege-clamped overrides, 8 safe slash commands with clean `/new`, priority context budget & frozen turn snapshot), text (markdown, type 14 rich-media, secret redaction) |
| Infrastructure | `src/infra/sqlite/` | Unified 2-tier SQLite WAL (`node:sqlite` `DatabaseSync`, `synchronous=NORMAL`, typed `StatementRegistry`, 16ms `BatchWriter`, atomic `VACUUM INTO` backup): `registry.sqlite` (accounts, server_config, durable proactive ledger) + per-bot `runtime.sqlite` (jobs with SQL CHECK, conversations, overrides, navigation names, review queue) |
| Infrastructure | `src/infra/octo/` | `OctoClient` (Keep-Alive, Singleflight coalescing, tiered TTL caches, Go int64 preservation), WuKong X25519 + AES-128-CBC WS, origin-allowlisted media, `isWafBlocked` WeakMap error branding |
| Infrastructure | `src/infra/channel-api/` | Declarative operation registry + uniform middleware pipeline (User Bot vs App Bot isolation; no webhooks, no OBO send, no deferred forms) |
| Infrastructure | `src/infra/dsh/` | Forward-compatible DSH `>=0.3.0` capability probe, `checkHostAuth` (`connection.admit` fail-closed 503), native presets (no `octo-text`), `AGENTS.md`/`SOUL.md`, turn isolation, `compactSession`, STT fallback |
| Infrastructure | `src/infra/eco/` | 60s cached `octo-cli` detector (no-shell `execFile`), SHA-256 verified GitHub installer, atomic `AGENTS.md` managed block |
| Application | `src/app/` | `BotSupervisor` (implements `OctoAppController`), event-driven `LaneScheduler` (0 idle SQL/s, <1ms wake, 1–8 parallel routes), `TurnRunner`, `RecoveryService` (0 idle timers), `AccountRegistryService`, `ProactiveService`, `OpsService`, `EcoService`, `AccountTelemetry` |
| API Gateway | `src/api/` | Authenticated `/api/dsh-channel-octo/*` declarative router, `SseBus` Delta SSE `/events`, ETag/304, CSRF (`X-DSH-Octo-Client: 1`), `Sec-Fetch-Site`, bounded JSON bodies, `Cache-Control: no-store`, response secret redaction |
| Web UI | `src/web/` | Thin browser shell `src/web/entry.tsx` -> `dist/client/entry.js` (`~16 KB`, `window.__ModuleLoader__.load`) + lazy-loaded 4-view React TSX Studio `src/web/studio.tsx` -> `dist/client/studio.{js,css}` with normalized Delta SSE store, `VirtualList`, `ChannelPicker`, and `zh`/`en` i18n |

## Non-Negotiable Invariants

1. **Zero cycles, zero layer violations, zero orphan modules**: `npm run check:gates` enforces this across the entire `src/` TS/TSX tree.
2. **Default-safe & permission-clamped**: New auto-behaviors (`autoTranscribeVoice`, `proactiveRoutes`, `/model` overrides) are opt-in. Per-channel overrides can **never** widen `permission`, `hostPermissions`, `toolScope`, `allowedUids`, `senderPolicy`, or `channelPolicy`.
3. **Zero secret leaks**: Never log, export, echo, or pass Bot tokens/API keys to models, error strings, `eco-cli`, telemetry, SSE, or config exports. All `/api/dsh-channel-octo/*` routes enforce `connection.admit` / owner `peer` (fail-closed 503), CSRF (`X-DSH-Octo-Client: 1`), `Sec-Fetch-Site`, and `Cache-Control: no-store`.
4. **WAF 403 vs business 403**: Only non-official/HTML HTTP 403 responses trigger `isWafBlocked` card fallback (`compact → display → typing`). Official JSON `err.server.*` 403s must always fail closed.
5. **No ambiguous replay**: Review queue requeue is strictly refused unless `attempts === 0` and no `result_id` is present. Never auto-replay uncertain sends.
6. **Bot kind isolation**: User Bot (`bf_`) supports DM, group, and thread; App Bot (`app_`) is authorized DM-only with no native command menu API.
7. **Clean `/new` & durable proactive ledger**: `/new` always opens a fresh session with no handoff summary; `/compact` invokes native `compaction`. Proactive push rate limits & idempotency keys persist in SQLite `proactive_ledger` across restarts.

## Standard Verification Commands

```sh
npm run typecheck
npm run build
npm run check:gates
npm test
npm run bench
npm pack --dry-run
```

## Documentation Index

- [docs/V3-HOST-CONTRACT.md](docs/V3-HOST-CONTRACT.md) — v3.0 DSH host & plugin contract
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — System layers, SQLite schema, shutdown contract
- [docs/DSH-HOST-CONTRACT.md](docs/DSH-HOST-CONTRACT.md) — DSH Web injected services, `AGENTS.md`/`SOUL.md` loading, turn isolation
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) — Capability & boundary matrix (User Bot vs App Bot)
- [docs/OCTO-ECOSYSTEM.md](docs/OCTO-ECOSYSTEM.md) — Octo platform repo map
- Workspace rules & skills: `.agent/rules/` and `.agent/skills/`

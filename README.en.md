# DSH Channel Octo (`v3.0.0`)

Connect **Octo IM** natively to **DeepSeek Harness (DSH) Web** (`>=0.3.0`, tested on `0.3.0-rc.4` and `0.4.0-alpha.1`). Completely rewritten in **Strict TypeScript + React TSX + esbuild** with **zero new runtime dependencies** (only `mdast-util-from-markdown` and `ws`).

[Latest Release](https://github.com/90le/dsh-channel-octo/releases/latest) · [中文](README.md) · [Architecture](docs/ARCHITECTURE.md) · [Capabilities](docs/CAPABILITIES.md) · [Host Contract](docs/DSH-HOST-CONTRACT.md) · [AGENTS.md](AGENTS.md)

---

## Quick Start

Requirements:
- **Node.js `24` or `26`** (built-in `node:sqlite`)
- **DSH Web `>=0.3.0`** (no hardcoded upper version cap)
- A configured DSH model and workspace
- An Octo Bot token (User Bot `bf_` for DMs/groups/threads; App Bot `app_` for authorized DMs only)

```sh
dsh plugin --profile web add /absolute/path/dsh-channel-octo-3.0.0.tgz
# or from GitHub
dsh plugin --profile web add github:90le/dsh-channel-octo
```

Restart DSH Web, open **Octo Studio** in the sidebar, and click **+ Add Bot** to complete the 3-step wizard (**1. Verify token → 2. Workspace & permissions → 3. Instructions & behavior**). Self-hosted HTTPS Octo APIs can be configured under **Ops & Eco → Self-hosted Octo server**.

---

## Highlights in v3.0.0

- **Strict TS + Contract-First (`src/contracts/`)**: Zero-dependency runtime schema validator with exact type inference shared across backend and browser, eliminating DTO drift, privilege escalation keys, and prototype pollution at compile and runtime.
- **Event-driven concurrency (`0.0 SQL/s` idle)**: `LaneScheduler` replaces polling timers with immediate wakeup (**`0.23ms`** avg dispatch latency, 1–8 parallel routes, strictly serialized per route).
- **Singleflight + tiered security cache**: Account-scoped `cardProfile` (5m), `rules` (10s), and shared `members` (30s) caches plus `Promise.all` parallel checks cut group-turn REST calls from `30–60` down to **`3`**. Inbound admission, mutating tools, uploads, and final delivery always perform live verification.
- **Unified 2-tier SQLite (WAL)**: `registry.sqlite` (accounts, server config, durable `proactive_ledger` for rate limits & idempotency surviving restarts) + per-bot `runtime.sqlite` (`jobs` with SQL `CHECK`, single-source `channel_overrides`, 16ms `BatchWriter`, atomic `VACUUM INTO` backups).
- **Modern 4-view React TSX Octo Studio**:
  - **Overview**: Real 24h KPIs (`turnsTotal`, online bots, active turns, avg/P95 TTFT, review alerts), 3-step quick start, recent chats with one-click `openSession`, slash command cheat-sheet.
  - **Bots & Rules**: Bot roster cards, visual ChoiceCard rules editor, and multi-group per-channel overrides with live group/topic discovery (strictly privilege-clamped).
  - **Proactive Push**: Durable rate limits, quiet hours, live channel picker, and one-click test push.
  - **Ops & Eco**: `octo-cli` detector, SHA-256 verified GitHub installer/updater, multi-workspace `AGENTS.md` sync, read-only **Doctor** health report (real card/WAF status), **Review Queue** (requeue strictly only `attempts === 0 && !result_id`), redacted config export/import, and atomic backups.
- **Delta SSE + thin loader shell**: `dist/client/entry.js` is **`15.88 KB`** (lazy-loading `studio.js` `119 KB` + `studio.css` `17 KB`), zero `MutationObserver`, normalized Delta SSE updates, and virtualized conversation list.
- **Clean scope**: 8 safe slash commands (`/help`, `/status`, `/new` with **no handoff summary**, `/stop`, `/compact` via native compaction, `/rules`, `/tools`, `/model [arg]`); WAF 403 elastic fallback (`compact → display → typing`) with fail-closed official JSON 403s. Removed legacy `0.2.x` hacks, `assistants` dual-track, webhook admin, OBO send, deferred forms, `handoff-summary`, `eco-cards`, and `octo-text`.

---

## Measured Benchmarks (v2.0 → v3.0.0)

| Metric | v2.0 | v3.0.0 |
|---|---|---|
| Idle SQL polling | `~6.7 SQL/s/bot` + `2.0/s` card poll | **`0.0 SQL/s`** |
| Enqueue-to-dispatch latency | `0–150ms` | **`0.23ms`** |
| Group-turn REST calls | `30–60` | **`3`** |
| Browser entry bundle | `client.js` `82.8 KB` | **`entry.js` `15.88 KB`** |
| npm tarball | `367.0 kB` / `109 files` | **`238.2 kB` / `17 files`** |

---

## Local Verification

```sh
npm ci
npm run typecheck
npm run build
npm run check:gates
npm test
npm run bench
npm pack --dry-run
```

---

## Documentation

- [AGENTS.md](AGENTS.md) — Single source of truth for contributors and AI agents
- [docs/V3-HOST-CONTRACT.md](docs/V3-HOST-CONTRACT.md) — DSH `0.3.x` / `0.4.x+` contract & capability probe
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Layers, 2-tier SQLite schema & event-driven engine
- [docs/DSH-HOST-CONTRACT.md](docs/DSH-HOST-CONTRACT.md) — Host services, workspace instructions & turn isolation
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) — User Bot / App Bot matrix & platform boundaries
- [docs/OCTO-ECOSYSTEM.md](docs/OCTO-ECOSYSTEM.md) — Octo ecosystem map & design rationale

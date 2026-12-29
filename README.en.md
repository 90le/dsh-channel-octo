# DSH Channel Octo (`v3.4.1`)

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
dsh plugin --profile web add /absolute/path/dsh-channel-octo-3.4.1.tgz
# or from GitHub
dsh plugin --profile web add github:90le/dsh-channel-octo
```

Restart DSH Web, open **Octo Studio** in the sidebar, and click **+ Add Bot** to complete the 3-step wizard (**1. Verify token → 2. Workspace & permissions → 3. Instructions & behavior**). Self-hosted HTTPS Octo APIs can be configured under **Global → Self-hosted Octo server**.

---

## Changes in v3.4.1

- Check explicit model choices on session resume. Some text-only Queue requests in direct messages omit tool definitions.
- Reuse unchanged messages still visible in the current session. On compatible DSH hosts, native batch replacements reduce duplicate historical snapshots while retaining the original events. Back up sessions before upgrading.
- Retry a direct-message access read or final card edit once on selected transport failures. Unconfirmed sends still require review. The private command selector now explains each setting.

## Octo Studio in v3.4.1

Select a bot in the sidebar or tap its name on mobile. Use Overview, Settings, Push and Health for the selected account. Changes to workspaces, models and permissions may reconnect a bot.

- Settings groups identity, model and tools, audience, replies, channel rules and workspace instructions. App bots support authorized direct messages only.
- Queue remains the default. Steer lets the same sender redirect eligible model streams. Completed actions cannot be undone. See [capabilities](docs/CAPABILITIES.md) for tool and shared-session boundaries.
- Global management covers preference comparison, bulk changes, CLI, sanitized migration and upgrade checks. Push requires an explicit enabled target and confirmation.
- Check for active tasks and back up before upgrading. Existing accounts retain their settings. New accounts default to files and group commands off.

The following measurements are historical and do not describe current model latency.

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

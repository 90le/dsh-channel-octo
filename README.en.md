# DSH Channel Octo (`v1.0.0`)

Connect **Octo IM** natively to **DeepSeek Harness (DSH) Web**. Uses DSH's own models, native sessions, tools, and approvals—supporting DMs, groups, threads, files & voice, interactive questions, deferred forms, progress cards, diagnostics, and an `octo-cli` ecosystem workbench.

[Latest Release](https://github.com/90le/dsh-channel-octo/releases/latest) · [中文](README.md) · [Architecture](docs/ARCHITECTURE.md) · [Capabilities](docs/CAPABILITIES.md) · [AGENTS.md](AGENTS.md)

## Quick Start

Requirements: Node.js **24 or 26**, DSH Web **>=0.2.1-rc.5**, a configured DSH model and workspace, and an Octo Bot token (User Bot `bf_` for DMs/groups/threads; App Bot `app_` for authorized DMs only).

```sh
dsh plugin --profile web add /absolute/path/dsh-channel-octo-1.0.0.tgz
# or from GitHub
dsh plugin --profile web add github:90le/dsh-channel-octo
```

Restart DSH Web. New installs default to `https://im.deepminer.com.cn/api`; self-hosted HTTPS APIs can be configured under **Settings → Octo Channel → Bot Accounts → Octo Server**. Add and verify a Bot token, assign its workspace/model/permissions, and toggle **Receive messages**. Open **Octo** in the sidebar to browse conversations (coexists with IM Connect).

## Highlights in v1.0.0

- **WAF 403 elastic progress cards**: Falls back `compact → display → typing` on non-official WAF 403 responses without misreporting permission errors or interrupting replies; adds 0.23/0.24 Chinese tool labels, sanitized summaries, and SHA-256 frame deduplication.
- **Live slash command console**: Real-time `/status`, `/rules`, `/tools`, `/model [arg]`, plus `/help`, `/new`, `/stop` with POSIX absolute path passthrough.
- **Per-channel overrides**: Override model, reasoning effort, preset, `soul`, voice auto-transcribe, progress mode, and timeout per `channel_id`, strictly clamped to account permissions.
- **Opt-in voice auto-transcription**: Transcribes inbound voice messages automatically for User Bots with `allowFiles` and `autoTranscribeVoice` enabled, with graceful fallback.
- **Context budget & frozen snapshot**: Priority-based budgeting (`rules > currentQuote > soul > groupHistory > attachmentPreview`) and deeply frozen per-turn snapshots.
- **Ops tooling**: Read-only **Doctor** diagnostics, sanitized **Review Queue** (requeue only explicitly unexecuted jobs), redacted config export/import, and pre-upgrade idle checks with atomic SQLite backups.
- **Controlled proactive push**: Explicit route registration, rate limits, quiet hours, idempotency deduplication, and live permission checks.
- **Octo CLI eco workbench**: Read-only `octo-cli` detector (zero secret reads) and `SKILL.md` / `AGENTS.md` snippet generator for Docs, Drive, HTML, Loop, Mail, Marketplace, and Messaging.
- **Modular DAG-clean architecture**: `channel-api`, `worker`, and `store` split into cycle-free submodules behind backward-compatible facades; shared 4s graceful shutdown (`CLOSE_DEADLINE_MS = 4000`) and versioned `0.26.18 → 1.0.0` migrations.

## Local Checks

```sh
npm ci
node --test test/architecture-dag.test.js
npm test
npm pack --dry-run
```

## Documentation

- [AGENTS.md](AGENTS.md) — Engineering entry point for AI agents and contributors
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Layers, submodules, SQLite schema & migrations
- [docs/DSH-HOST-CONTRACT.md](docs/DSH-HOST-CONTRACT.md) — DSH Web host contract, instructions & turn isolation
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) — Feature & boundary matrix (User Bot vs App Bot)
- [docs/OCTO-ECOSYSTEM.md](docs/OCTO-ECOSYSTEM.md) — Octo ecosystem map and design rationale
- `.agent/rules/` & `.agent/skills/` — Always-on guardrails and reusable dev/release skills

# Octo Ecosystem Map & Integration Strategy

> Distilled from the 2026-12-24 Octo platform survey (35 public `Mininglamp-OSS` repositories).

## Strategic Decision: Why `dsh-channel-octo` Stays DSH-Native

Do **not** replace `dsh-channel-octo` with `octo-channel-gateway` + `octo-runtime-adapter-dsh`.

- Official **Gateway + Runtime** (`Gateway → runtime-client → Runtime Kernel → Adapter → Provider`) is a standalone multi-process IPC architecture (IPC v2, Runtime ≥ 1.1.14).
- `dsh-channel-octo` is a **DSH Web native plugin** with deeper host integration: native sidebar, per-Bot assistants, live `AGENTS.md`/`SOUL.md` editing, DSH tool approvals, deferred forms, subagent continuation, same-user WS steering, and full IM Connect coexistence.
- **Right approach**: Keep the DSH-native architecture, adopt proven Gateway/Runtime engineering patterns, and delegate non-IM domains to `octo-cli`.

## Patterns Adopted from Official Repos

| Official Repo (Latest npm / State as of 2026-12-24) | Adopted in `dsh-channel-octo v1.0.0` |
|---|---|
| `octo-channel-gateway` (npm `1.0.5`, GitHub `v1.0.2`, Issue #47 WAF 403) | WAF 403 elastic card fallback (`compact → display → typing`), shared 4s `close()` deadline (`CLOSE_DEADLINE_MS = 4000`), read-only `doctor` diagnostics |
| `octo-runtime` (npm `1.1.16`, GitHub `v1.1.15`, `inputs / agentEnv` contract) | Frozen per-turn context snapshot (`buildTurnSnapshot()`) and priority context budgeting (`src/context-budget.js`) |
| `octo-cli` (48 ops / 7 domains) | Read-only detector & workspace Skill/`AGENTS.md` snippet generator (`src/eco-cli.js`, `src/eco-view.js`) without sharing Bot tokens |

## Key Platform Repositories

- **Core & protocol**: `octo-server` (REST/WS/Bot API), `octo-im` (WuKongIM long connection), `octo-lib` (Go shared types/crypto), `octo-admin`, `octo-auth`, `octo-speech` (ASR microservice), `octo-smart-summary`, `octo-search-indexer`, `octo-mail`, `octo-marketplace`, `octo-plugin-lib`, `octo-version-sync` (`octo-matter` archived).
- **Clients**: `octo-web` (Web + Electron, card rendering), `octo-android`, `octo-ios`, `octo-cli`, `octo-chrome-extension`.
- **Channel / runtime**: `octo-channel-gateway`, `octo-runtime` (~15 harness adapters incl. `dsh`), `octo-adapters` (stalled; README outdated).
- **5 standalone `*-channel-octo` references** (direct-to-IM, bypassing Gateway/Runtime):
  - `openclaw-channel-octo` (OpenClaw plugin, v1.5.3)
  - `cc-channel-octo` (Claude Code / Agent SDK gateway)
  - `codex-channel-octo` (Codex SDK gateway)
  - `hermes-channel-octo` (hermes-agent plugin)
  - `agentscope-channel-octo` (AgentScope 2.0 adapter, Python)
- **External IM gap**: No public Slack, Feishu/Lark, Discord, or Telegram adapters exist in the 35 public Octo repos.
- **Activity note**: As of 2026-12-24, public `main` branches had no commits in December 2026; check npm versions (`octo-channel-gateway@1.0.5`, `octo-runtime@1.1.16`) alongside GitHub tags.

# Architecture — DSH Channel Octo v3.0.0

## Layered Overview

```mermaid
flowchart LR
  subgraph Contracts["src/contracts/ (Zero-Dep Shared Schemas)"]
    C["schema / octo / config / api / events / host"]
  end

  subgraph Core["src/core/ (Pure I/O-Free Domain)"]
    FSM["AccountFSM / JobFSM / DshTurnFSM"]
    CARD["AdaptiveCard AST / WAF 403 / Progress / Display"]
    POL["Overrides Clamp / 8 Slash Commands / Context Budget"]
    TXT["Markdown / Rich-Media Type 14 / Secret Redaction"]
  end

  subgraph Infra["src/infra/ (Adapters)"]
    SQL["sqlite/ (registry.sqlite + runtime.sqlite + BatchWriter)"]
    OCTO["octo/ (Singleflight + Tiered Cache + WuKong WS + Media)"]
    CAPI["channel-api/ (Declarative Op Registry + Middleware)"]
    DSH["dsh/ (HostCapabilities 0.3+/0.4+ / DshHost / Isolation)"]
    ECO["eco/ (octo-cli SHA-256 Installer + AGENTS.md Sync)"]
  end

  subgraph App["src/app/ (Orchestration)"]
    SUP["BotSupervisor + LaneScheduler (0 idle SQL/s)"]
    RUN["TurnRunner + RecoveryService"]
    SVC["AccountRegistry / ProactiveService / OpsService / EcoService"]
  end

  subgraph Edge["API & Web UI"]
    API["src/api/ (Typed Router + Delta SSE + Auth/CSRF/no-store)"]
    WEB["src/web/ (entry.tsx 16KB Shell + Lazy 4-View TSX Studio)"]
  end

  C -.shared.-> Core
  C -.shared.-> Infra
  C -.shared.-> App
  C -.shared.-> API
  C -.shared.-> WEB
  WEB <-->|Typed JSON + Delta SSE| API
  API --> SUP
  SUP --> SVC
  SUP --> RUN
  RUN --> Core
  RUN --> Infra
  SVC --> SQL
  SVC --> OCTO
  SVC --> ECO
```

## Build Artifacts (`npm run build`)

Built by `scripts/build-v3.mjs` (`esbuild`, devDependency only; runtime dependencies remain strictly `mdast-util-from-markdown` and `ws`):

- `dist/server/index.js` — Cordis server plugin entry (compiled from `src/index.ts`).
- `dist/client/entry.js` — Thin browser shell wrapped in `window.__ModuleLoader__.load({ id: 'dsh-channel-octo', factory(require) { ... } })`, externalizing `react` and `@deepseek-ai/*`.
- `dist/client/studio.js` — Lazy-loaded React TSX Studio chunk wrapped as `export function __loadStudio(require){...}` (zero bare `import ... from "react"`).
- `dist/client/studio.css` — Single design-token stylesheet mapped to DSH `--dsw-alias-*` light/dark variables.
- `dist/contracts/index.js` — Compiled contract bundle for Node tests.

## 2-Tier SQLite Schema (`node:sqlite`, WAL)

1. **`registry.sqlite`** (per Octo endpoint):
   - `server_config`, `accounts` (no `assistants` table, no raw tokens), `proactive_routes`, `proactive_idempotency`, `proactive_rate_events` (durable cross-restart proactive ledger).
2. **`bots/<id>/runtime.sqlite`** (per Bot):
   - `binding`, `conversations`, `conversation_history`, `jobs` (with SQL `CHECK` constraint on `state`), `card_bindings`, `channel_overrides` (single source of truth), `inbox_routes`, `inbox_staged`, `inbox_seen`, `event_recovery`, `directory_recovery`, `directory_groups`, `message_event_acks`, `inbox_event_discoveries`, `pending_card_acks`, `channel_navigation_names`.
   - Uses explicit `StatementRegistry` (no `db.prepare` monkey-patching), 16ms `BatchWriter`, and atomic `VACUUM INTO` backups.

## Key Engineering Guarantees

- **Gate enforcement (`npm run check:gates`)**: `96` TS/TSX modules, `0` cycles, `0` layer violations, `0` orphan modules.
- **Event-driven dispatch**. `LaneScheduler` serializes each route with 1–8 parallel routes and no idle SQL polling. On a restored WebSocket cursor, the first new inbound job triggers an event read before dispatch so older queued messages can enter the same ordering. Concurrent arrivals share the read. If the event service fails, recovery retries and live dispatch remains available. Order across unavailable event pages cannot be guaranteed.
- **DM progress**. A card can display up to three successive queued text replies. Each turn retains its own database row, permission checks, response and receipt. Only a confirmed terminal edit may pass its card ID, revision and timing summaries to the expected successor in the same DM and DSH session. The handoff expires after five seconds and is cleared on stop. No background timer is allocated for it. Routes with no handoff use their usual progress mode.
- **Timing**. Queue wait starts at plugin receipt and ends at runner entry. Execution runs from entry to frame generation. The total excludes final card edit latency and client rendering. A live card shows a bounded count of waiting messages on its existing updates. It does not expose queued text.
- **Event reads**. A restored WebSocket prefix that contains the triggering message can cover the first passive progress poll within two poll intervals. ACK draining still runs. A new live job, reconnect, interactive prompt, missed ID or expired window requires a fresh read. Later polls run normally.
- **Native steering**. Both live and recovered jobs enter SQLite before the runner offers them to the current host turn. The runner serializes admission and reserves only an eligible queued row against its running parent and session. Reservation precedes the native next-step insertion. An owned model stream can be cancelled with a hook reason bound to the inserted message ID and the inbox preserved. Only a matching abort followed by the same message claimed on the immediately following turn can transfer ownership. Other cases retain native same-turn steering. An external stop still invalidates the entire task. Sending and receipt updates cover the parent and accepted inputs together. An interrupted merged turn cannot use the standalone ready-text retry path.
- **Card deduplication**. For the first hour, the elapsed label changes at least once per second and the edit interval is at least 1200 ms. Hour-scale labels have minute precision, so the runner then compares frame fingerprints. Terminal edits always persist independently of transient updates.
- **WAF 403 elastic fallback**: `isWafBlocked(error)` uses `WeakMap`-branded official error evidence. Only explicit WAF/HTML 403 responses trigger `compact → display → typing`; official JSON `err.server.*` 403s always fail closed.
- **Graceful shutdown**: `CLOSE_DEADLINE_MS = 4000` shared across `BotSupervisor` and `LaneScheduler`.

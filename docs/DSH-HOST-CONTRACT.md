# DSH Host Contract — DeepSeek Harness Integration

`dsh-channel-octo` runs inside DSH Web (`>=0.2.1-rc.5`, Node.js `24` or `26`) as a native Cordis plugin.

## Injected Host Services

Declared in `src/index.js`:

- `agents`, `agentDefaultModel`, `agentPresets`, `sessions`, `tools`, `systemPrompt`
- Optional: `webServer` (mounts `/api/dsh-channel-octo/*`), `connection` (auth via `requestRejection`), `permissionPresets`, `userQuestions`

Client bundle injections (`package.json` → `dsh.client.inject`):

- `@deepseek-ai/dsh-client-locale`
- `@deepseek-ai/dsh-client-ui-primitives`
- `@deepseek-ai/dsh-client-ui-slots`
- `@deepseek-ai/dsh-client-ui-settings`
- `@deepseek-ai/dsh-client-ui-workspace`

## Workspace Instructions (`AGENTS.md` / `SOUL.md`)

Managed per bound workspace in `src/workspace-instructions.js` with disk-version conflict detection (refuses stale overwrites, UTF-8 files ≤ 32 KiB):

- **`AGENTS.md`**: Working rules & conventions. Loaded natively by DSH presets (standard/PTC/creative). Octo does **not** inject a duplicate copy.
- **`SOUL.md`**: Persona, tone, and communication style. Read by Octo at the start of each new Octo task and injected into that turn's context only (not ordinary Web turns).

## Turn Ownership & Isolation

- **Different conversations** run in parallel (configurable `1–8`, default `4` per Bot).
- **Same native session**: Existing Web turns and subagents finish before Octo runs; new Web messages stay in DSH's native queue and resume after Octo releases its temporary scoped tools, question bridge, and instructions. Web replies are never forwarded to Octo.
- **Channel overrides**: Per-channel overrides (`provider`, `model`, `reasoningEffort`, `agentPreset`, `threadRuleMode`) isolate session keys when they differ from account defaults. Overrides can **never** widen `hostPermissions` or `toolScope`.
- **Subagent continuation**: A main turn finishing does not end the Octo request while owned subagents/background tasks are still running; progress keeps refreshing on the same card until the final reply is confirmed.

## Coexistence with IM Connect

`dsh-channel-octo` uses its own plugin ID, credential refs, SQLite state, and sidebar `Octo` entry. It does **not** depend on, modify, or lock any version of `dsh-im-connect`.

## Management API Security

All routes under `/api/dsh-channel-octo/*` enforce:

1. Host authentication — supports both DSH `0.2.x` (`connection.requestRejection(req)`) and DSH `0.3.x` (`connection.admit(request)` / `webserver/authorize` owner `peer`), failing closed with `503` if unavailable
2. `trustedEditor` header + `Sec-Fetch-Site` check on mutations and sensitive reads
3. `Cache-Control: no-store` on all responses
4. Secret redaction (`redactSecrets`) — Bot tokens are never echoed, exported, or passed to models

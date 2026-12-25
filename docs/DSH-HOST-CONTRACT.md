# DSH Host Contract — DeepSeek Harness Integration (`v3.0.0`)

`dsh-channel-octo` runs inside DSH Web (`>=0.3.0`, Node.js `24` or `26`) as a native Cordis plugin. See also [V3-HOST-CONTRACT.md](V3-HOST-CONTRACT.md) for the exact `0.3.0-rc.4` vs `0.4.0-alpha.1` probe report.

## Injected Host Services

Declared in `src/index.ts`:
- Required: `agents`, `agentDefaultModel`, `agentPresets`, `sessions`, `tools`, `systemPrompt`
- Optional (probed via `probeHostCapabilities(ctx)`): `webServer`, `connection` (`admit` + `connection.authentication`), `permissionPresets`, `userQuestions`, `compaction`, `speechToText` / `speech`, `credentials`, `workspaceRegistry`, `subagents`, `jobs`, `llm`, `progressUpdates`

Client bundle injections (`package.json` → `dsh.client.inject`):
- `@deepseek-ai/dsh-client-locale`
- `@deepseek-ai/dsh-client-ui-primitives`
- `@deepseek-ai/dsh-client-ui-slots`
- `@deepseek-ai/dsh-client-ui-settings`
- `@deepseek-ai/dsh-client-ui-workspace`

> **Host note**: In DSH `0.4.0-alpha.1`, `ctx.locale.subscribe` relies on `this` binding; `src/web/entry.tsx` wraps it as `(listener) => ctx.locale.subscribe(listener)` before passing to `useSyncExternalStore`.

## Workspace Instructions (`AGENTS.md` / `SOUL.md`)

Managed per bound workspace in `src/infra/dsh/workspace-instructions.ts` with SHA-256 disk-revision conflict detection (UTF-8 files ≤ 32 KiB):
- **`AGENTS.md`**: Working rules & conventions loaded natively by DSH presets. Octo does **not** inject a duplicate copy.
- **`SOUL.md`**: Persona, tone, and style read by Octo and injected only into active Octo turns (never ordinary Web turns).

## Turn Ownership & Isolation

- **Different conversations** run in parallel (configurable `1–8`, default `4` per Bot).
- **Same native session**: Existing Web turns and subagents finish before Octo runs; new Web messages stay in DSH's native queue and resume after Octo releases its scoped tools, question bridge, and instructions. Web replies are never forwarded to Octo.
- **Channel overrides**: Never widen `hostPermissions`, `permission`, or `toolScope`.
- **Subagent continuation**: A main turn finishing does not end the Octo request while owned subagents or background jobs remain active.

## Management API Security

All routes under `/api/dsh-channel-octo/*` enforce:
1. Host authentication via `checkHostAuth` (`connection.admit` / owner `peer`), **failing closed with `503`** if unavailable (legacy `0.2.x` `requestRejection` removed)
2. `X-DSH-Octo-Client: 1` CSRF header + `Sec-Fetch-Site` check (`cross-site` / `same-site` blocked globally)
3. `Cache-Control: no-store` on every response (including SSE & assets)
4. `redactSecrets` on all JSON responses and SSE frames

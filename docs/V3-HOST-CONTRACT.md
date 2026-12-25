# v3.0 DSH Host Contract (`0.3.x` / `0.4.x` / Future)

> Grounded in live inspection of local `@deepseek-ai/dsh@0.3.0-rc.4` and npm `@deepseek-ai/dsh@0.4.0-alpha.1` (probed 2026-12-25).

## Version Policy

- `package.json` declares `"engines": { "dsh": ">=0.3.0" }` with **no hardcoded upper version cap**.
- Legacy `0.2.x` compatibility (`connection.requestRejection`, `StandaloneSidebar` DOM hijacking, `document.body` `MutationObserver`, duplicate Settings forms) is **removed in v3.0**.
- All optional or evolving host APIs MUST be accessed through `HostCapabilities` (runtime feature detection, never string-matching version numbers).

## Probed Diff: `0.3.0-rc.4` → `0.4.0-alpha.1`

| Area | `0.3.0-rc.4` (Local) | `0.4.0-alpha.1` (Registry) | v3.0 Adaptation |
|---|---|---|---|
| Node engine | `^24.22.3 \|\| >=26.13.1` | `^24.22.3 \|\| >=26.13.1` | Keep `^24.0.0 \|\| ^26.0.0` (CI runs Node 24) |
| Added packages | — | `@deepseek-ai/dsh-progress-updates` | Treat as optional host enhancement via capability probe |
| Removed packages | `@deepseek-ai/dsh-agent-tool-presentation`, `@deepseek-ai/dsh-experimental-ralph-bundle`, `@deepseek-ai/dsh-tool-workflow`, `@deepseek-ai/dsh-workflow-ptc` | Removed | Never depend on or inject these packages |
| Compaction | `@deepseek-ai/dsh-command-compact` (`compactManual`, `compactIfNeeded`) | Retained (`0.4.0-alpha.1`) | Probe `compaction.compactManual ?? compaction.compactIfNeeded` |
| Client loader | `window.__ModuleLoader__.load({ id, factory(require) { ... } })` | Retained | `esbuild` wraps `dist/client/entry.js` with exact `ModuleLoader` format, externalizing `react` and `@deepseek-ai/*` |

## Required Core Services (Server)

- `agents` (`get`, `create`, `resume`, `list`)
- `agentDefaultModel` (`currentSelection`)
- `agentPresets` (`defaultId`, `mount`, `composedPreset`, `compositionInventory`)
- `sessions` (`flush`, `list`, `remove`)
- `tools` (`restrict`, `guard`, `presentAs`)
- `systemPrompt` (`section`, `context`)

## Optional Probed Services (`HostCapabilities`)

Every optional service degrades cleanly when absent (no crash, explicit capability flag in `Doctor` / `/status`):

- `webServer` (`register`, `protocol`)
- `connection` (`admit(request)`) + `connection.authentication` scope; fallback to authorized `peer` (`peer.principal.kind === 'owner'`), **failing closed with `503`** if neither is available.
- `permissionPresets` (`names`, `optionOf`, `current`, `set`)
- `userQuestions` (`answer`, `attachWait`)
- `compaction` (`compactManual`, `compactIfNeeded`)
- `speechToText` / `speech` (`transcribe` / `recognize`)
- `credentials` (`set`, `resolve`, `unset`)
- `workspaceRegistry` (`list`, `create`, `archivedSessionIds`)
- `subagents` (`waitForTreeWork`, `waitForChildren`, `drainDescendants`, `drainChildren`)
- `jobs` (`list`, `events`)
- `llm` (`listProviders`, `listModels`, `resolveModelInfo`)

## Client Loader & Slot Contract

`package.json` `dsh.client.inject`:
- `@deepseek-ai/dsh-client-locale`
- `@deepseek-ai/dsh-client-ui-primitives`
- `@deepseek-ai/dsh-client-ui-slots`
- `@deepseek-ai/dsh-client-ui-settings`
- `@deepseek-ai/dsh-client-ui-workspace`

Registered slots (single Studio control plane, lightweight Settings shortcut):
- `main` (`key: 'dsh-channel-octo'`) — Lazy-loaded React TSX `OctoStudio`
- `sidebar.panellist` (`id: 'dsh-channel-octo'`) — Native sidebar icon & label
- `sidebar.panellist.trailing` (`id: 'dsh-channel-octo'`) — Online dot / review count pill
- `settings.section` & `settings.section.icon` — Lightweight status summary card + "Open Octo Studio" button (`layout.selectPanel`)
- `sidebar.workspaces.session.row.action` & `sidebar.workspaces.session.menu.item` — Clean row status & copy-ID action (no DOM hijacking)

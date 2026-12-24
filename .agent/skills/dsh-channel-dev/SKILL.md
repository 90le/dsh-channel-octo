---
name: dsh-channel-dev
description: Workflow for implementing new Octo IM tools, slash commands, DSH host hooks, channel overrides, or Web UI views in dsh-channel-octo.
---

# DSH Channel Dev Skill

Follow these steps whenever modifying features in `dsh-channel-octo`:

1. **Check the boundary first**: Read `AGENTS.md` and `docs/OCTO-ECOSYSTEM.md`. Confirm the change belongs in this DSH plugin rather than `octo-server` or `octo-cli`.
2. **Locate the right submodule**:
   - Channel API op → `src/channel-api/{groups,threads,messages,webhooks,cards,voice}.js` (re-exported by `src/channel-api.js`)
   - Slash command → `src/im-controls.js`, `src/bot-commands.js`, `src/worker/commands.js`
   - Inbound/execution/delivery/recovery → `src/worker/{inbound,execution,delivery,recovery}.js`
   - SQLite persistence → `src/store/{schema,jobs,conversations,recovery,proactive}.js` + `src/migrations.js`
   - Web route / UI view → `src/web.js` (`modules` map + `uiVersion` hash) + `src/*-view.js`
3. **Enforce invariants**:
   - Clamp any per-channel override to account `hostPermissions` and `toolScope`.
   - Enforce `connection.requestRejection`, `trustedEditor`, and `Cache-Control: no-store` on web routes.
   - Check `isWafBlocked(error)` vs `officialApiErrorCode(error)` for HTTP 403 paths.
   - Keep `src/` strictly cycle-free (place pure shared helpers in leaf modules).
4. **Add tests & verify**:
   - Add targeted test coverage in `test/`.
   - Run `node --test test/architecture-dag.test.js` and `npm test`.

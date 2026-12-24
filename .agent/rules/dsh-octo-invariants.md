# DSH Channel Octo — Engineering Invariants

These rules always apply when editing this repository.

1. **Host & mission boundary**: Build strictly as a native DSH Web plugin bridging Octo IM ↔ DSH Agent. Do not re-implement `octo-server`, `octo-cli`, `octo-channel-gateway`, or `octo-runtime`.
2. **DAG acyclicity**: Never introduce circular imports under `src/`. Put shared pure helpers in leaf modules (e.g., `src/octo-primitives.js`).
3. **Facade compatibility**: Preserve top-level re-exports in `src/channel-api.js`, `src/worker.js`, `src/store.js`, and `src/octo.js`.
4. **Security by default**:
   - All new management HTTP routes in `src/web.js` require `connection.requestRejection`, `trustedEditor` (for mutations/sensitive reads), and `Cache-Control: no-store`.
   - Never read, log, export, or expose Bot tokens or credentials in errors, progress cards, `doctor`, `review-queue`, or `eco-cli`.
   - Per-channel overrides must always clamp `hostPermissions` and `toolScope` to the account ceiling.
   - `review-queue` must refuse requeue of attempted or ambiguously sent jobs.
5. **WAF 403 discipline**: Treat HTTP 403 as WAF-blocked **only** via `isWafBlocked(error)` (WeakMap-branded non-official response). Official JSON `err.server.*` 403 errors remain hard permission denials.
6. **Bot kind separation**: Preserve User Bot (`bf_`) vs App Bot (`app_`) checks; App Bot remains authorized DM-only without native command menus, group tools, or `autoTranscribeVoice`.
7. **Graceful shutdown**: Respect `CLOSE_DEADLINE_MS = 4000` when draining progress writes and ACKs during `dispose()`.

---
name: octo-protocol-check
description: Verify whether a requested feature should live in dsh-channel-octo, call octo-cli, or wait for official Octo Server/Gateway APIs.
---

# Octo Protocol Check Skill

Use this before designing any new Octo platform integration:

1. **Consult `docs/OCTO-ECOSYSTEM.md` and `docs/CAPABILITIES.md`**.
2. **Classify the capability**:
   - **Octo IM Bot API** (messages, groups, threads, cards, media, webhooks, speech transcribe) → implement directly in `src/channel-api/` using verified Bot routes.
   - **Non-IM Octo domains** (Docs, Drive, HTML, Loop, Mail, Marketplace) → do **not** re-implement backend APIs here; update `src/eco-cli.js` domain catalog or Skill/AGENTS snippet to delegate to the host's `octo-cli`.
   - **User-session-only or missing Bot routes** (e.g., message reactions, pins, deletes, native Bearer streaming, thread rename) → document the gap clearly in `docs/CAPABILITIES.md`; do not spoof user sessions or fake success.
3. **Verify Bot kind**: Confirm whether User Bot (`bf_`) only or also App Bot (`app_`) authorized DM.
4. **Verify error contract**: Map official `err.server.*` codes in `src/api-errors.js`; treat non-official HTML 403 as WAF via `isWafBlocked`.

---
name: release-verification
description: Pre-release validation checklist for dsh-channel-octo covering DAG acyclicity, full tests, package manifest, and git hygiene.
---

# Release Verification Skill

Run these checks before cutting a release or tagging a version:

1. **DAG acyclicity**: `node --test test/architecture-dag.test.js` → must pass with 0 circular dependencies.
2. **Full test suite**: `npm test` → must finish with `fail 0`.
3. **Package manifest**: `npm pack --dry-run` → verify version matches `package.json`, all `src/**`, `docs/**`, `AGENTS.md`, `README.md`, `README.en.md` files are included, and no legacy/junk files are packed.
4. **Secret & hygiene check**: Confirm `git status` is clean and no tokens, `.env` files, or local SQLite DBs are tracked.
5. **Optional host smoke check** (when DSH CLI is available): `npm run smoke:web -- /path/to/dsh/lib/bin.js`.

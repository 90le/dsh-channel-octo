# Testing, Migrations & Release Rules

1. **Unit & integration tests**: Every behavior change needs focused tests under `test/*.test.js` using Node's built-in `node --test` runner.
2. **No regressions**: Before committing, both `node --test test/architecture-dag.test.js` and `npm test` must finish with `fail 0`.
3. **Migration safety**: Any change to config schema or SQLite tables must be idempotent, aligned between `src/store/schema.js` and `src/migrations.js`, and covered by backup/rollback tests.
4. **Package integrity**: Verify `npm pack --dry-run` succeeds and includes all `src/**`, `docs/**`, `AGENTS.md`, `README.md`, and `README.en.md` files with no stray artifacts.
5. **No unrequested pushes**: Never push branches/tags or deploy to live servers unless explicitly requested by the user.

# Optimization Roadmap (Completed in `v3.0.0`)

The v1.6 → v2.0 incremental roadmap has been superseded and completed by the full **`v3.0.0` Strict TypeScript + React TSX rewrite**.

See the current documentation:
- [README.md](../README.md) / [README.en.md](../README.en.md) — Overview, quick start, real benchmarks, and screenshots
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — v3.0 layered architecture, build outputs, and 2-tier SQLite schema
- [docs/CAPABILITIES.md](CAPABILITIES.md) — Feature matrix, 8 safe slash commands, and intentional v3.0 removals
- [docs/DSH-HOST-CONTRACT.md](DSH-HOST-CONTRACT.md) & [docs/V3-HOST-CONTRACT.md](V3-HOST-CONTRACT.md) — DSH `0.3.x` / `0.4.x+` host contract and probe report

## v2.0 → v3.0.0 Measured Summary

- Idle SQL polling: `~6.7 SQL/s/bot` + `2.0/s` card poll → **`0.0 SQL/s`**
- Enqueue-to-dispatch latency: `0–150ms` → **`0.23ms`**
- Group-turn Octo REST calls: `30–60` → **`3`**
- Browser entry bundle: `client.js` `82.8 KB` → **`dist/client/entry.js` `15.88 KB`**
- npm tarball: `367.0 kB` / `109 files` → **`238.2 kB` / `17 files`**

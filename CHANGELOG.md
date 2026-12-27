# Changelog

## 1.1.0 — 2026-12-27

- Added read-only `memory_list`, `memory_get`, `memory_history`, and `checkpoint_get` operations.
- Validates each result shape without requiring a role field on list responses.
- Maps gateway 400/403/404/409 responses to short, safe error messages without returning subprocess stderr.

## 1.0.0 — 2026-12-27

- Initial public release.
- Adds the session-scoped, read-only `team_memory` tool for `context` and `resume`.

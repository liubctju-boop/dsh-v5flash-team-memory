# Changelog

## 1.2.0 — 2026-12-27

- Adds optional `checkpoint_save` support. It is hidden from the tool schema and rejected unless the plugin config explicitly sets `writeEnabled: true`.
- Validates checkpoint payload, task/checkpoint versions, uses the official client's stdin JSON protocol, and marks the write call non-concurrency-safe.
- Reports unknown write outcomes without retrying and tells the caller to re-read the task and checkpoint.
- Keeps all existing read-only commands unchanged and leaves production grants at `read` by default.

## 1.1.1 — 2026-12-27

- Add support for DSH `0.4.0-rc.1` after checking the 0.4.0 upgrade guides; no plugin API surface used by this plugin changed.

## 1.1.0 — 2026-12-27

- Added read-only `memory_list`, `memory_get`, `memory_history`, and `checkpoint_get` operations.
- Validates each result shape without requiring a role field on list responses.
- Maps gateway 400/403/404/409 responses to short, safe error messages without returning subprocess stderr.

## 1.0.0 — 2026-12-27

- Initial public release.
- Adds the session-scoped, read-only `team_memory` tool for `context` and `resume`.

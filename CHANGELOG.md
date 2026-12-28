# Changelog

## 1.3.0 — 2026-12-28

- Add opt-in bounded recall for a single dispatched or explicitly numbered task, respecting review filters and invalid checkpoints.
- Restrict all writes by role when `stageRoles` is specified. Add `stage_save` and `experience_draft` with version-pinned sources, explicit partial results and no automatic retries or approval.
- Support a private, client- and profile-bound rollout policy. Keep no-config installs read-only.
- Provide an optional, separately deployed review board in the source repository. Only the configured SSO owner can inspect evidence and approve or archive a specific draft version. No approval command is added to the plugin or role RPC.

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

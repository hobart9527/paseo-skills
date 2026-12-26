# W2-A3: Continuous Multi-Change Delivery & Wave-DAG Planning

## Why
Real production sessions revealed four structural friction points after W2-A2:
1. Orchestrators bypassed `isBusyWaitPolling` 17 times using non-empty `setTimeout` callbacks (`console.log(...)`) while waiting for async waves, and stalled when `wave_dispatch` lacked the structured `yield_turn` handoff contract.
2. `STOP_SIGNAL_RE` matched historical mentions of `BLOCKED`/`INCOMPLETE` anywhere in `tailText`, and `auditMainSessionTurn` ignored uncommitted real dirty edits.
3. Intermediate Changes in user-authorized continuous multi-Change plans paused with `ready_for_delivery_confirmation` instead of returning `auto_ship_local_and_continue` (local `--cleanup`, no `git push`).
4. Cross-layer or `>=8`-file edits were dispatched as a single `BATCH(1)` writer without Wave-DAG overload guidance or D2 `wave_plan` concurrency metrics.

## What Changes
- **T-01 (`bash-guard.mjs`, `tools.ts`, `guards.ts`, `watchdog.ts`):** Harden `isBusyWaitPolling` for Node `setTimeout` / `Atomics.wait` and Python `time.sleep` pure waits; add `nextAction: "yield_turn"` async handoff contract to `wave_dispatch` and update `toolReminder`; scope `STOP_SIGNAL_RE` to the stripped tail of `tailText` with standalone verdict-line matching; handle uncommitted real dirty edits in `auditMainSessionTurn` via deterministic `dirty:<hash>` fingerprint.
- **T-02 (`change-state.mjs`, `config.ts`, `tools.ts`):** Add unified-only `workflow` field (`{ continuous?: boolean, updatedAt?: string }`) to `paseo-change-state.json` using shared dir-lock atomic RMW; add optional `continuous` param to `change_start`; return `auto_ship_local_and_continue` + `shipLocalCommand` from `wave_status({ consumeReviewAgentId })` on final PASS when `continuous === true`.
- **T-03 (`scheduler.ts`, `tools.ts`, `templates/tasks.md`, `schema.yaml`):** Export `assessSingleWriterOverload` and `isWaveConcurrentReady`; enforce `singleWriterReason` (>=10 chars) soft-guidance for single-writer dispatches across >=8 files or >=2 top-level packages/layers (excluding `ceshi` and grouping `packages/server/{src,test}` into one bucket); emit `wave_plan` telemetry; add `Wave:` metadata and Wave-DAG planning guidance to `tasks.md` template and `schema.yaml`.
- **T-04 (`scorecard.mjs`, `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`):** Aggregate `wave_plan` events into `d2.wavePlans` (honestly `null`/`UNVERIFIED` when `total === 0`, keeping `guidance_requested` out of `total`) and align docs concisely.

## Out of Scope
- Merging into `main`, pushing to remote, reloading the Paseo plugin, or restarting the daemon.
- Adding new tools beyond the 5 Golden Path tools (`change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`).
- Modifying `~/.paseo/`, `~/.claude/`, or external repositories.

## Amendments

- 2026-12-26: Use ADDED Requirements delta sections for SCEN-W2A3-01..08 to match W2-A2 convention and keep unmodified historical SCEN IDs out of changed-test closure checks

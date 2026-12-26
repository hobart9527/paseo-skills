# Pipeline Control

Pipeline Control provides a server-only daemon control plane for the Paseo Direct-Worktree Golden Path (ADR-0019/0021). Legacy `slice_dispatch`, `slice_land`, and `MergeTrain` were retired in W2-A2.

## What it does

- Attaches exactly **5 Golden Path tools** (`change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`) to interactive non-worker agents; `change_start` / `wave_status` surface `routing` (`<=3` files fast-path vs `>=4` files delegated wave), `queueDepth`, `queuedTasks`, `reviewerPool`, `leases`, `activeWorktree`, `hasLocalEdits`, `strictTdd`, `adoptedMidflight`, and `amendmentCount`.
- `change_start` atomically creates a clean `feat/<slug>` linked worktree off the default branch, hydrates `node_modules`, binds Tier 2-Lite (`--none`) or scaffolds Tier 2-Spec (`prepare-author` writing repo maps to `<commonGitDir>/paseo-repo-map.md`), optionally persists `continuous` in unified `paseo-change-state.json` `workflow`, opens its Paseo workspace, pins `activeWorktree`, and emits `sessionHygieneWarning` when the same orchestrator session starts a 2nd+ distinct feature branch.
- `agent.turn.after` records `change_turn_audit` telemetry for direct-worktree main sessions and performs bounded turn-end auto-continue (`PIPELINE_AUTO_CONTINUE_MAX=3`, `PIPELINE_AUTO_CONTINUE=off` to disable) for new commits OR uncommitted real dirty edits (deterministic `dirty:<hash>` fingerprint) when the stripped response tail has no stop/merge-confirmation cues or standalone `BLOCKED`/`INCOMPLETE` verdict line and ready tasks or unverified/unsigned outer gates remain (never merging into `<default>` or pushing).
- `wave_dispatch` dispatches single workers, batch DAG waves (`tasks: [...]`, optional `dependsOn`, constrained module globs), or parallel read-only `role: "chanpin"` recon tasks (allowed on `main`/`master`, zero writer slot/lease/guard usage, provider-aware read-only mode from `policy.json#readOnlyModeByProvider`), returns the non-polling `yield_turn` handoff contract on dispatch/queue, fails closed (`stage: "batch-dispatch-failed"`) when every task in a batch fails, emits `wave_plan` telemetry, and guides overloaded single writers (`>=8` files or `>=2` top-level layers, excluding `ceshi`) to split into a Wave DAG or pass `singleWriterReason` (`>=10` chars). Writer tasks queue behind `maxConcurrentWriters` backpressure, drain on slot release (including abnormal close/archive via `auditLeaseTurn`), and honor `listImmediateReservations`. `wave_extend_lease` atomically appends validated disjoint scopes to both store and per-agent guard file.
- `slice_review` persists structured P0/P1 findings plus `findingsReportSummary`, warm-reuses prior healthy heterogeneous `anchasi` on R2/R3 with `prevSha..HEAD` fix diff, accepts R2/R3 HEAD `--incremental` verify receipts when an ancestor full closure receipt exists (keeping R1 and `tier2-ship` full `--closure` strict), archives workspaces on snapshot release, and clears `findingsReportSummary` when `wave_status({ consumeReviewAgentId })` consumes a terminal non-retained review (`wave_status` returns `auto_ship_local_and_continue` + `shipLocalCommand` on final PASS when `workflow.continuous === true`).
- Enforces cross-provider dispatch invariants in `agent.create.before`, `agent.open.before`, and `agent.turn.before`: ordinary interactive writers may share unmanaged worktrees; managed writers share a worktree only with disjoint file leases. Write-mode sessions (`full-access`/`auto`/`bypassPermissions`) sharing `agent_profile_chanpin`'s provider/model are NOT misclassified as `role: "chanpin", access: "reader"` without explicit label, title, or read-only mode.
- Reads per-worktree state (`binding`, `verify`, `verifyIncremental`, `risk`, plus unified-only `workflow`) from unified `<gitDir>/paseo-change-state.json` with transparent fallback to legacy individual JSON files.
- Compacts `~/.paseo/pipeline-control-state.json` by dropping legacy `slices` on save, pruning completed reviews/leases/queue after `6h`, and pruning continuations after `24h`.
- Monitors active tracked agents for provider 429/503/quota failures, stalled independent reviewers, and stale `inTurn: true` writers.

## Setup

- Requires Paseo 0.21.6 or later with daemon plugins enabled.
- Configurable environment variables: `PIPELINE_PLUGIN_BYPASS=1`, `PIPELINE_MAX_CONCURRENT_WRITERS` (default `3`), `PIPELINE_REVIEW_STALL_MS` (default `240000`), `PIPELINE_RETAINED_SNAPSHOT_TTL_MS` (default `3600000`), and `PIPELINE_TELEMETRY=off`.

## Capabilities and limits

- Makes no external network calls.
- Reads local Paseo daemon configuration (`config.json`), provider health (`provider-health.json`), per-worktree `<gitDir>/paseo-change-state.json` (with legacy fallback), guard files (`paseo-task-guard.json`), and review ledger (`paseo-reviews.jsonl`).
- Out-of-scope edits by non-Claude workers are rejected deterministically during Post-Turn Lease Diff Audit (`wave_dispatch`) before commit/merge.
- Run `pipeline-run.mjs entropy-gc [--repo <path>] [--apply]` for safe cleanup of clean merged linked worktrees and expired detached `/tmp/paseo-review-*` snapshots.

# Pipeline Control

Pipeline Control provides a server-only daemon control plane for the Paseo Direct-Worktree Golden Path (ADR-0019) and optional isolated `slice/*` worktrees.

## What it does

- Attaches 1-hop agent tools (`change_start` [Step 1], `wave_dispatch` [ADR-0019 primary], `slice_review`, `wave_status`, plus `[Fallback]` `slice_dispatch` / `slice_land`) to interactive non-worker agents; `wave_status` surfaces `leases`, `activeLeases`, `activeWorktree`, `hasLocalEdits`, `strictTdd`, `adoptedMidflight`, and `amendmentCount`.
- `change_start` atomically creates a clean `feat/<slug>` linked worktree off the default branch (refusing non-default bases unless `allowNonDefaultBase: true`), hydrates `node_modules`, binds Tier 2-Lite (`--none`) or scaffolds Tier 2-Spec (`prepare-author`), opens its Paseo workspace, and pins `activeWorktree` on the caller session.
- `agent.turn.after` records `change_turn_audit` telemetry for direct-worktree main sessions and performs bounded turn-end auto-continue (`PIPELINE_AUTO_CONTINUE_MAX=3`, `PIPELINE_AUTO_CONTINUE=off` to disable) only when the turn produced a new commit without stop/question cues and ready tasks or unverified/unsigned outer gates remain.
- `wave_dispatch` dispatches workers directly into the current `feat/*` worktree with explicit non-overlapping file leases (also accepting `labels["pipeline.lease"]` on `create_agent`), snapshots baseline dirty-file hashes, writes per-agent guard slots under `<gitDir>/paseo-task-guards/<agentId>.json` (exempting the parent coordinator so it can commit), injects `PIPELINE_AGENT_GUARD_FILE` / `PIPELINE_SHARED_WORKTREE_LEASE=1` + prompt guardrails on `agent.open.before`, runs a deterministic Post-Turn Lease Diff Audit in `agent.turn.after` (emitting `lease_diff_violation` on out-of-scope edits), and wakes the coordinator once the wave completes.
- `slice_review` prepares a detached read-only review snapshot via `brief tier2-review --snapshot`, filters ephemeral scratch files (`handoff-progress.md`, `.DS_Store`) consistently with `tier2-verify`, excludes direct-worktree contributors (including active `shangshu` and `Pipeline-Role` commit trailers) for heterogeneity, dispatches an external `anchasi` reviewer (honoring 1+1 budget and circuit-breaker failover), parses and records the verdict on `agent.turn.after`, releases clean snapshots, and notifies the parent (including repair guidance on `BLOCKED`).
- Enforces cross-provider dispatch invariants in `agent.create.before`, `agent.open.before`, and `agent.turn.before` across Claude, Codex, and Antigravity using canonical `server/policy.json` and `server/roles.json`: ordinary interactive writers may share a primary checkout or unmanaged linked feature worktree (admitted with one nonblocking warning per overlapping warm turn), and **managed writers may share a worktree under ADR-0019 when every non-parent active and incoming writer declares disjoint file leases** (`writeScope` or `labels["pipeline.lease"]`; missing or overlapping leases fail closed). Writer/reviewer exclusion stays symmetric, unified per-repository concurrent writer caps (covering both `slice/*` and `feat/*` leased writers), pre-dispatch 1+1 review budgets, canonical + bare provider-prefix cooldown failover (`provider/model` and bare `provider` keys), and `shangshu` orchestrator classification as `"reader"` remain enforced. Rolls back newly prepared slice worktrees and `paseo-task-guard.json` if `slice_dispatch` fails during agent creation.
- Serializes slice landings per repository through an asynchronous merge train (`slice_land` is handoff-safe across compacted sessions for inactive prior-session slices in the same repo and target feature worktree), consumes single-source `nextWave` cues from `land-slice`, automatically cleans up ancestor-verified merged temporary `slice/*` worktrees (archiving idle local workspaces without deleting branches or touching the default branch), and reports completion or diff-scope audit failures back to the parent agent via queued messages.
- Monitors active tracked agents for provider 429/503/quota failures, stalled independent reviewers, and stale `inTurn: true` writers (reconciling `inTurn: false` when Paseo reports `idle`, `closed`, `error`, or missing past staleness to prevent slot deadlocks), marking unhealthy providers in cooldown and notifying the parent agent.

## How it works

The plugin runs inside the Paseo daemon subprocess and coordinates with the local `paseo-pipeline` CLI scripts (`pipeline-run.mjs`) for Git worktree creation, RW-Scope dependency radar, verification, and diff-scope auditing. Waiting lifecycle hooks perform fast local metadata checks only and fail open on unexpected runtime errors.

## Setup

- Requires Paseo 0.21.6 or later with daemon plugins enabled.
- Dispatch and land prefer `pipeline-run.mjs` next to the registered local `plugin/` directory, then fall back to `PIPELINE_HOME`, `~/.zshenv`, or the default local `skills/paseo-pipeline` path.
- Configurable environment variables: `PIPELINE_PLUGIN_BYPASS=1` (global kill switch), `PIPELINE_MAX_CONCURRENT_WRITERS` (default `3`), `PIPELINE_REVIEW_STALL_MS` (default `240000`), and `PIPELINE_TELEMETRY=off`.

## Capabilities and limits

- Only owned slices (or inactive prior-session slices during session handoff in the same repo and target feature worktree) targeting linked non-default feature worktrees can land via plugin tools. Automatic post-land cleanup only removes ancestor-verified merged temporary `slice/*` worktrees and archives idle local workspaces; it never deletes branches or touches the default branch. Default merges, scope overrides and branch deletion require separate human approval outside the plugin.
- Session opens check admission synchronously. Warm turns and nested creations have notification-only hooks: conflicting managed/review turns are interrupted after start, not prevented synchronously, and a failed stop does not release the turn lock. Ordinary writer overlap on a warm turn is admitted with one nonblocking notification instead of conflict handling.
- The watchdog checks timeline timestamps before stopping a reviewer; missing activity evidence does not trigger cancellation. Local Claude hooks retain dispatch checks if the plugin is unavailable.

- Reads local Paseo daemon configuration (`config.json`), provider health state (`provider-health.json`), Git worktree guard files (`paseo-task-guard.json`), and review records (`paseo-reviews.jsonl`).
- Persists lightweight slice and active-agent tracking state under `~/.paseo/pipeline-control-state.json` and appends telemetry records to `~/.paseo/harness-metrics.jsonl`.
- Makes no external network calls.
- Because Paseo does not expose a synchronous per-edit `PreToolUse` hook across all providers, out-of-scope edits by non-Claude workers are rejected deterministically during Post-Turn Lease Diff Audit (`wave_dispatch`) and `slice_land` diff-scope auditing (`slice_dispatch`) before merge.

# Pipeline Control

Pipeline Control provides a server-only daemon control plane for the Paseo single micro-slice delivery track.

## What it does

- Attaches 1-hop agent tools (`slice_dispatch`, `slice_review`, `slice_land`, and `wave_status`) to interactive non-worker agents so slices are prepared, dispatched, independently reviewed asynchronously, and landed without multi-hop copy-paste.
- `slice_review` prepares a detached read-only review snapshot via `brief tier2-review --snapshot`, dispatches an external heterogeneous `anchasi` reviewer (honoring 1+1 budget and circuit-breaker failover), parses and records the verdict on `agent.turn.after`, releases clean snapshots, and notifies the parent (including repair guidance on `BLOCKED`).
- Enforces cross-provider dispatch invariants in `agent.create.before`, `agent.open.before`, and `agent.turn.before` across Claude, Codex, and Antigravity: ordinary interactive writers may share a primary checkout or unmanaged linked feature worktree (allowed at create, reopen, and warm turn, with one nonblocking best-effort user warning per overlapping warm turn naming the shared worktree and advising isolated worktrees for concurrent edits; delivery failures never stop or deny), while hard single-writer exclusion still applies when either side is a managed Pipeline worker (explicit assignment, worker dispatch, or slice identity) or the target is a guarded task, linked slice/task worktree, or detached review snapshot; writer/reviewer exclusion stays symmetric, per-repository concurrent writer caps, pre-dispatch 1+1 review budgets, canonical + bare provider-prefix cooldown failover (`provider/model` and bare `provider` keys), and `shangshu` orchestrator classification as `"reader"` remain enforced. Rolls back newly prepared slice worktrees and `paseo-task-guard.json` if `slice_dispatch` fails during agent creation.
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
- Because Paseo does not expose a synchronous per-edit `PreToolUse` hook across all providers, out-of-scope edits by non-Claude workers are rejected deterministically during `slice_land` diff-scope auditing before merge.

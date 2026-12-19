# Pipeline Control

Pipeline Control provides a server-only daemon control plane for the Paseo single micro-slice delivery track.

## What it does

- Attaches 1-hop agent tools (`slice_dispatch`, `slice_land`, and `wave_status`) to interactive non-worker agents so slices are prepared, dispatched, and landed without two-hop copy-paste.
- Enforces cross-provider dispatch invariants in `agent.create.before` across Claude, Codex, and Antigravity: same-worktree single-writer and writer/reviewer locks, per-repository concurrent writer caps, pre-dispatch 1+1 review budgets, and automatic provider cooldown failover.
- Serializes slice landings per repository through an asynchronous merge train and reports completion or diff-scope audit failures back to the parent agent via queued messages.
- Monitors active tracked agents for provider 429/503/quota failures and stalled independent reviewers, marking unhealthy providers in cooldown and notifying the parent agent.

## How it works

The plugin runs inside the Paseo daemon subprocess and coordinates with the local `paseo-pipeline` CLI scripts (`pipeline-run.mjs`) for Git worktree creation, RW-Scope dependency radar, verification, and diff-scope auditing. Waiting lifecycle hooks perform fast local metadata checks only and fail open on unexpected runtime errors.

## Setup

- Requires Paseo 0.21.6 or later with daemon plugins enabled.
- Dispatch and land prefer `pipeline-run.mjs` next to the registered local `plugin/` directory, then fall back to `PIPELINE_HOME`, `~/.zshenv`, or the default local `skills/paseo-pipeline` path.
- Configurable environment variables: `PIPELINE_PLUGIN_BYPASS=1` (global kill switch), `PIPELINE_MAX_CONCURRENT_WRITERS` (default `2`), `PIPELINE_REVIEW_STALL_MS` (default `240000`), and `PIPELINE_TELEMETRY=off`.

## Capabilities and limits

- Only owned slices targeting linked non-default feature worktrees can land via plugin tools. Default merges, scope overrides and branch deletion require separate human approval outside the plugin.
- Session opens check admission synchronously. Warm turns and nested creations have notification-only hooks: conflicting turns are interrupted after start, not prevented synchronously. A failed stop does not release the turn lock.
- The watchdog checks timeline timestamps before stopping a reviewer; missing activity evidence does not trigger cancellation. Local Claude hooks retain dispatch checks if the plugin is unavailable.

- Reads local Paseo daemon configuration (`config.json`), provider health state (`provider-health.json`), Git worktree guard files (`paseo-task-guard.json`), and review records (`paseo-reviews.jsonl`).
- Persists lightweight slice and active-agent tracking state under `~/.paseo/pipeline-control-state.json` and appends telemetry records to `~/.paseo/harness-metrics.jsonl`.
- Makes no external network calls.
- Because Paseo does not expose a synchronous per-edit `PreToolUse` hook across all providers, out-of-scope edits by non-Claude workers are rejected deterministically during `slice_land` diff-scope auditing before merge.

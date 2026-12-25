# ADR-0021: Native Paseo Agent Scheduling Plane, Convergent Review Loop & Zero-Bloat Pruning

- **Status:** Accepted
- **Date:** 2026-12-25
- **Amends:** ADR-0019, ADR-0020

## Context
Production evidence after ADR-0020 revealed four structural bottlenecks:
1. **Low automated review pass rate (12.5%):** `slice_review` cold-started a fresh `anchasi` session on every recheck without persisting structured P0/P1 findings or passing `prevSha..HEAD` fix deltas, and `brief.mjs` leaked raw `<R1..R5>` placeholders on `Tier 2-Lite` (`mode: "none"`) branches.
2. **Telemetry pollution (32.3%):** `verify-runner.mjs` stripped `NODE_TEST_CONTEXT` before spawning child processes and `emitTelemetry` lacked temp/fixture `cwd` guards against writing to `~/.paseo/harness-metrics.jsonl`.
3. **Hard-fail concurrency & orphan workspaces:** `wave_dispatch` rejected excess writers with `concurrency-cap` errors instead of queuing DAG tasks, and review snapshot cleanup deleted worktree folders without archiving Paseo workspaces (`workspaces.json` reached 1,065 entries).
4. **Code bloat & fault blind spots:** Production code grew from ADR-0015's target to 13,004 LOC due to duplicated config/ledger/guard helpers and zero-adoption dual-track scaffolding; `providerFaultPattern` missed model-unavailable/auth failures (`claude-haiku-5-5` `WorkspaceAutoName` caused all 31 `turn_failed` daemon log entries).

## Decision
1. **Convergent Review Loop:** Persist structured P0/P1 findings (`severity`, `location`, `summary`, `sha`, `agentId`, `providerPair`, `round`) on `TrackedReviewRecord`. On R2/R3, warm-reuse the prior healthy heterogeneous `anchasi` session via `paseo.agents.ref(prevAgentId).send(...)` with only `priorFindings` and `prevSha..HEAD` diff; fall back to cold start with the identical delta constraint when unavailable. Auto-fill `Tier 2-Lite` brief fields from binding reason, commit subjects, and `diff --stat`.
2. **Layered Verification Caching:** Keep outer-gate `tier2-verify --closure` + `treeSha` receipts unchanged while adding `paseo-tier2-verify-incremental.json` caching for incremental/repair rounds (also hitting full PASS receipts on matching `treeSha`).
3. **Hard Telemetry Isolation & Fault Expansion:** Preserve telemetry isolation across nested `node --test` subprocesses via `PIPELINE_TELEMETRY=0` when `NODE_TEST_CONTEXT` is stripped, drop temp/fixture/`repo` writes to the default production JSONL file, and expand `policy.json#providerFaultPattern` for model-unavailable, `unrecognized_model`, auth-expiry, and `silent_empty_exit` faults.
4. **Native Scheduler Plane (`plugin/server/scheduler.ts`):**
   - Route providers by capability × SDK usage/diagnostic (`listUsage`/`diagnostic`, graceful fallback) × family heterogeneity (`reviewer.family !== implementer.family`).
   - Upgrade `wave_dispatch` to support single or batch DAG submissions with `dependsOn`, queuing tasks beyond `maxConcurrentWriters` into `ControlStateStore.queue` and auto-draining ready tasks in `auditLeaseTurn` with a single wave-complete wakeup.
   - Expose routing decisions (`fast_path_inline` for `<=3` files vs `delegated_wave` for `>=4` files), `queueDepth`, `queuedTasks`, and `reviewerPool` in `change_start` / `wave_status`.
   - Archive Paseo workspaces safely during snapshot release and review completion (`archiveWorkspaceSafe`).
5. **One-In, One-Out Pruning:** Consolidate duplicated ledger/config/state/lease/cleanup helpers across `config.ts`, `state.ts`, `scheduler.ts`, `tools.ts`, and `lib/slice-dispatch.mjs` while preserving all permanent safety invariants (scope locks, immutable Red tests, heterogeneous review, `HUMAN_ACCEPT` human-only gate, non-default landing).

## Consequences
- Review rechecks converge on targeted deltas instead of full re-audits; production telemetry stays free of test-fixture rows.
- `wave_dispatch` absorbs bursts via DAG backpressure queuing instead of failing callers.
- Production LOC decreases cleanly below the 13,004 baseline; `slice_dispatch`/`slice_land` remain thin fallbacks solely for mutually exclusive envs and `--strict-tdd` `ceshi` Red oracle slices.

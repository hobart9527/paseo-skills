# Proposal: Golden Path Scheduler & Zero-Bloat Convergence (Plan A)

## Background & Evidence
- Production telemetry (`~/.paseo/harness-metrics.jsonl`, 6,363 rows) contains **32.3%** test-fixture pollution (`2,053` rows), rooted in `verify-runner.mjs:68` deleting `NODE_TEST_CONTEXT` and missing temp/fixture `cwd` guards in `emitTelemetry`.
- Net ADR-0020 review `PASS` rate is **12.5%** (`BLOCKED` 64.3%, `HUMAN_ACCEPT` 23.2%) because `slice_review` cold-starts a fresh `anchasi` session on every recheck without persisting structured P0/P1 findings or passing `prevSha..HEAD` fix deltas, and `brief.mjs` leaks unfilled `<R1..R5>` placeholders on `Tier 2-Lite` (`mode: "none"`) branches.
- `tier2-verify` median runtime in `approval-hub` is **192.1s** (p90 213.6s, max 321.4s) because incremental/repair-round runs do not reuse cached verification receipts or narrow package scopes.
- All 31 daemon `turn_failed` events stem from Paseo's `WorkspaceAutoName` invoking `claude/claude-haiku-5-5` (diagnostic `[claude-code:unrecognized_model] {"model":"meta","query_source":"generate_session_title"}`), and `providerFaultPattern` misses model-unavailable/auth failures.
- Prod code grew from ADR-0015's `<=4,000 LOC` discipline to **13,004 LOC** (`test/` adds 10,157 LOC), while `wave_dispatch`, `incremental` review, `spec_amended`, and `provider_circuit_breaker` had 0 live hits and `workspaces.json` accumulated 1,065 entries (106 temp/review).

## Scope
### Phase 1 — Golden-Path Convergence & Stop-the-Bleeding
1. **Convergent review loop**: persist structured P0/P1 `BLOCKED` findings (`sha`, `agentId`, `reviewWorktree`, `providerPair`, `round`), warm-reuse the branch's `anchasi` session on R2/R3 with `priorFindings` + `prevSha..HEAD` fix diff (falling back to cold-start with the same delta constraint if unavailable), and auto-fill `Tier 2-Lite` reviewer brief fields from `paseo-change-binding.json`, commit subjects, and `diff --stat` (never emitting raw `<R1..R5>` placeholders).
2. **Layered fast verification**: preserve full outer-gate `tier2-verify --closure` + `treeSha` cache reuse; add incremental receipt caching for repair/incremental rounds so unchanged trees and single-point fixes skip redundant full-suite runs.
3. **Hard telemetry isolation & real metrics**: stop deleting `NODE_TEST_CONTEXT` in `verify-runner.mjs`, reject temp/fixture `cwd` writes to production JSONL when `PIPELINE_TELEMETRY_FILE` is unset, and emit `reviewRound`, `reviewerReused`, `dispatchMode`, `queueWaitMs`, `delegated`.
4. **Expanded fault classification & read-only diagnosis**: extend `providerFaultPattern` to cover model-unavailable/no-access, `unrecognized_model`, auth expiry, and silent empty exit; document the `claude-haiku-5-5` and `shangshu`/`gongbu` `claude/flash` collision root causes with suggested diffs (no direct writes to `~/`).

### Phase 2 — Native Paseo Agent Scheduling Plane & One-In-One-Out Pruning
1. **Native scheduler (`plugin/server/scheduler.ts`)**:
   - Capability × quota × heterogeneity router reading `paseo.providers.listUsage()` / `paseo.providers.diagnostic()` with graceful fallback, enforcing `reviewer.family !== implementer.family`.
   - DAG task queue & backpressure in `wave_dispatch` (accepting single or batch/dependency tasks; queuing instead of hard-failing when `activeWriters >= maxConcurrentWriters`, auto-draining ready tasks on slot release, and emitting a single wave-complete wakeup).
   - Warm session affinity pool & TTL/archive hygiene for short-lived workers and review snapshots.
   - Native lifecycle alignment (`workspaces` archiving in `releaseSnapshotWorktree` / cleanup paths; leaner `watchdog.ts`).
2. **One-In, One-Out pruning (target significant net reduction from 13,004 prod LOC toward <=7,000 LOC)**:
   - Retire/collapse zero-adoption `slice_dispatch` / `slice_land` / `lib/slice-dispatch.mjs` / `MergeTrain` duplicate track into the unified scheduler & direct-worktree flow (keeping minimal compatibility wrappers only where tests/ADR invariants strictly require CLI `land-slice`/`dispatch-slice` or consolidating cleanly).
   - Collapse duplicated helpers between `plugin/server/config.ts` and `lib/hook-core.mjs`, and prune overlapping rules in `hooks/tool-guard-hook.mjs` while keeping Claude local Edit scope + security hard denies.
   - Unify legacy single-file `paseo-task-guard.json` and `paseo-task-guards/<agentId>.json` handling.
   - Record `docs/adr/0021-golden-path-scheduler-and-pruning.md`, update `docs/adr/README.md`, `skills/paseo-pipeline/SKILL.md`, `plugin/OVERVIEW.md`, and prepare suggested diffs for `~/.paseo/config.json`, `~/.claude/CLAUDE.md`, `~/.paseo/task-routing.md`.

## Boundaries & Non-Goals
- **MUST NOT** merge into `main` or run `git push`.
- **MUST NOT** modify `~/.paseo/config.json`, `~/.claude/CLAUDE.md`, or `~/.paseo/task-routing.md`.
- **MUST NOT** reload running Paseo plugins or restart the daemon.
- Preserve all hard safety invariants: scope locks, immutable Red tests, heterogeneous review, `HUMAN_ACCEPT` human-only gate, non-default landing, and `tier2-verify --closure`.

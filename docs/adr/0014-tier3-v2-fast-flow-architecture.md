# ADR-0014: Tier 3 v2 Fast-Flow Architecture (Resilient Supervisor, Lean Contracts & Parallel Adversarial Verification)

- **Status:** Accepted; partially superseded by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md)
- **Date:** 2026-12-17
- **Drivers:** Forensic audit of `approval-hub` session `55a56210` (`submit-attachment-fact-chain`, 190m elapsed / $118.98+ recorded cost with only 3/8 P0 tasks merged) exposed seven systemic Tier 3 bottlenecks: (1) 89m front-loaded contract/R0 waterfall (105KB Markdown, cold-start `hanlin` re-reading 97 files after Phase A audit); (2) serial `Review: strict` (`ceshi` Red → `gaogong` Green) turning critical-path hubs into 60m+ waterfalls plus immutable-test deadlocks; (3) `lib/executor.mjs` falling through a hardcoded 600s `waitAgent` timeout to run `auto_commit_dirty` under a live running worker and crashing `STALLED`; (4) main-session 380K-token polling/heartbeat tax ($24); (5) `worker-check.mjs` reading stale local `tasks.md` instead of `integration/<change>` (`SCOPE_VIOLATION` split-brain) and untracked test artifacts deadlocking with `tool-guard`; (6) `LIVE_MODEL` ignoring `strict`/overhead costs and non-blocking oversized hub tasks starving 50% of the DAG; (7) zero provider circuit breaking on 503/quota faults.

## Decision

1. **Activity-Driven Supervisor & Provider Circuit Breaker (`lib/executor.mjs`, `lib/paseo.mjs`, `lib/roles.mjs`):**
   - Replace bare `pollTimeoutSec = 600` fall-through with `waitPaseoAgentUntilTerminalAsync` (sliced wait + `inspectAgent` liveness/activity tracking). Never enter `worker-check` or `tryDeterministicHeal` while an agent is still `running`.
   - Add local provider health cooldown (`~/.paseo/provider-health.json`) and declarative role `fallbackProfiles` in `lib/roles.mjs` for sub-5s automatic failover on `429`/`503`/quota errors.
   - Raise default `workerCap` from `3` to `5`, drop redundant `*/15` cron heartbeats while `executor.mjs` runs, and pre-warm `.tsbuildinfo` caches in `hydrateWorktree`.

2. **Single-Source Task Gates & Test Artifact Sandbox (`lib/task-gate.mjs`, `worker-check.mjs`, `lib/bash-guard.mjs`, `lib/hook-core.mjs`, `lib/verify-runner.mjs`, `lib/paths.mjs`, `lib/harness-config.mjs`):**
   - Route `worker-check.mjs` through `lib/tasks-source.mjs#readTasksMarkdown` (`integration/<change>` authoritative, falling back to local disk for Tier 2).
   - Inject isolated `PASEO_TEST_TMPDIR` in `verify-runner.mjs`, support `.paseo/harness.json` `verify.ephemeralPaths` in `filterDirtyPorcelain`, allow guarded workers to `rm` strictly untracked scratch files inside their own worktree, and allow `ceshi` self-fixes via `ceshiAgentId` in `paseo-task-guard.json`.

3. **Lean Executable Contracts, Static R0 & Parallel Adversarial Testing (`openspec-schema-v2/`, `freeze-check.mjs`, `brief.mjs`, `acceptance-run.mjs`, `lib/tasks.mjs`, `lib/schedule.mjs`):**
   - Add `paseo-pipeline-v2` lean contract mode (`baseline-facts.md` + concise `specs/` + `tasks.md`; `acceptance.md` compiled in-memory by `acceptance-run.mjs` when absent; `--inherit-facts` in `brief.mjs` to eliminate double-discovery).
   - Add static route/entry & scope-gap advisories, contract-bloat advisory (`>20KB`), calibrated `LIVE_MODEL`, `BLOCK_HUB_BOTTLENECK` on high-fanout oversized hubs (`--strict-hub` / v2 default), and Risk-Tiered `R0: mechanical(@<sha>)` sign-off when structural + Wave 0 skeleton gates pass with zero open decisions.
   - Add `Review: adversarial` mode in `lib/tasks.mjs` and `lib/executor.mjs`: runs an independent adversarial tester in parallel with the implementer against Wave 0 interfaces and merges both into integration without serial critical-path blocking.

## Consequences

- **Positive:** Compresses Tier 3 pre-code ceremony from ~89m to <10m, eliminates supervisor/gate deadlocks and 503 stall loops, removes high-context orchestrator polling tax, and unlocks 3.5x–4.5x real concurrency.
- **Compatibility:** Strictly additive for Tier 1 and Tier 2 (`openspec-schema/` v1, `openspec-schema-tier2/`, `tier2-verify`, `tier-gate`, and `tool-guard` Tier 0/1/2 paths remain unchanged and backward-compatible).

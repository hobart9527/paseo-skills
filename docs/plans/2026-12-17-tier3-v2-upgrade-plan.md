# Paseo Pipeline Tier 3 v2 Fast-Flow Upgrade Plan

> **Status: Historical — superseded by [ADR-0015](../adr/0015-single-micro-slice-track-and-pruning-discipline.md).** Tier 3 v2 is retired; current rules: `~/.claude/CLAUDE.md` + `skills/paseo-pipeline/SKILL.md`.

- **Date:** 2026-12-17
- **Trigger:** Forensic root-cause analysis of `approval-hub` session `55a56210` (`submit-attachment-fact-chain`: 190m elapsed, `$118.98+` recorded Claude cost excl. Codex/Antigravity, only 3/8 P0 tasks merged; 89m spent on 105KB contract + R0, `executor.mjs` crashed at 600s and auto-committed under live `T-01`, `T-02` hit 3x Codex 503 + `ceshi→gaogong` serial bottleneck + 3 gate deadlocks).
- **Decision Record:** [ADR-0014](../adr/0014-tier3-v2-fast-flow-architecture.md).
- **Tier 1 / Tier 2 Safety Guarantee:** All Tier 3 v2 changes are strictly additive or scoped to Tier 3 / guarded task worktrees. Tier 1 (`tier-gate`, `tool-guard` primary paths) and Tier 2 (`openspec-schema-tier2`, `tier2-verify`, `dispatch-slice`) retain 100% backward compatibility while benefiting from provider failover and `executor --mode light` stability.

## Target Metrics (vs. `55a56210` Baseline)

| Metric | Tier 3 v1 (Baseline) | Tier 3 v2 Target | Gain |
|---|---:|---:|---:|
| End-to-End Wall-Clock (8 tasks / 25 files) | ~5.5–6.5h | 25–35m | 10×–12× |
| End-to-End Cost | ~$180–220 | $15–25 | 8×–10× |
| Pre-Code Ceremony (Recon + Contract + R0) | 89m / 105KB | ≤ 8m / ≤ 15KB | 11× |
| Orchestrator Polling / Heartbeat Tax | 22 turns / $23.82 | ≤ 2 turns / < $1 | 24× |
| Effective Parallelism | ~1.2× | 3.5×–4.5× | 3.3× |
| Gate Deadlocks & Provider Failover Latency | 3 deadlocks / 8m stall | 0 deadlocks / < 5s | Eliminated |

## Rollout Waves

### Wave 1 — Engine Resilience & Deadlock Elimination (3×–4× immediate speedup)
1. **Activity-Driven Wait & Live-Agent Guard (`lib/paseo.mjs`, `lib/executor.mjs`):**
   - Implement `waitPaseoAgentUntilTerminalAsync` (120s sliced wait + liveness check via `inspectAgent` / activity progress; configurable `stallSec`).
   - Refuse `worker-check` and `tryDeterministicHeal` (`auto_commit_dirty`) unless agent reached terminal `idle`/`closed`.
2. **Provider Health Circuit Breaker & Fallback Chain (`lib/paseo.mjs`, `lib/roles.mjs`, `lib/executor.mjs`):**
   - Persist provider cooldowns in `~/.paseo/provider-health.json` on `429`/`503`/quota errors; auto-failover via role `fallbackProfiles` in `<5s`.
3. **Single-Source `tasks.md` (`lib/task-gate.mjs`, `worker-check.mjs`):**
   - Route `worker-check.mjs` through `lib/tasks-source.mjs#readTasksMarkdown` so `integration/<change>` scope amendments take effect immediately (falls back to disk for Tier 2).
4. **Test Sandbox & Guard Deadlock Fixes (`lib/harness-config.mjs`, `lib/paths.mjs`, `lib/verify-runner.mjs`, `lib/bash-guard.mjs`, `lib/hook-core.mjs`, `lib/worktree-ops.mjs`):**
   - Inject `PASEO_TEST_TMPDIR` in `verify-runner.mjs`; support `.paseo/harness.json` `verify.ephemeralPaths` in `filterDirtyPorcelain`.
   - Allow guarded task workers to `rm` strictly untracked non-protected scratch files inside their worktree.
   - Track `ceshiAgentId` in `paseo-task-guard.json` so `ceshi` can fix its own Red test without self-lock, and validate `static_check` on `ceshi` handoff.

### Wave 2 — Lean Contract, Static R0 & Parallel Adversarial Verification (7×–8× cumulative)
1. **Lean Executable Contract (`openspec-schema-v2/`, `freeze-check.mjs`, `acceptance-run.mjs`, `brief.mjs`):**
   - Support `schema: paseo-pipeline-v2` (`baseline-facts.md` + `specs/` + `tasks.md`, optional `proposal.md`/`design.md`/`acceptance.md`; `acceptance-run.mjs` compiles matrix in-memory from `specs/` + `tasks.md` when `acceptance.md` is absent).
   - Add `--inherit-facts <path>` in `brief.mjs` to pass Phase A audit facts directly without cold-start re-discovery.
   - Add `ADVISORY_CONTRACT_BLOAT` (`>20KB`), static route/entry sanity check, and `R0: mechanical(@<sha>)` sign-off validation when structural + Wave 0 skeleton gates pass cleanly.
2. **Parallel Adversarial Testing (`lib/tasks.mjs`, `lib/executor.mjs`, `templates/author.md`, `SKILL.md`):**
   - Add `Review: adversarial` mode alongside `standard`/`strict`/`mechanical`/`deferred`.
   - In `executor.mjs`, dispatch `adversarial` tester concurrently with the implementer (separate worktree/branch or isolated test file) and merge/verify together at integration, eliminating serial `ceshi → gaogong` critical-path blocking.

### Wave 3 — Anti-Hub Scheduling, High-Concurrency Pool & Cache Warming (10×+ target)
1. **Calibrated Scheduling & Hub Gate (`lib/schedule.mjs`, `freeze-check.mjs`):**
   - Calibrate `LIVE_MODEL` to account for `strict` serial overhead and lean vs. legacy base overhead.
   - Add `BLOCK_HUB_BOTTLENECK` (for `paseo-pipeline-v2` / `--strict-hub`) / advisory (v1 compat) on non-skeleton tasks with `fanOut >= 2 && (est === 'L' || scenarios > 6)`.
2. **Higher Concurrency & Incremental Build Cache (`lib/executor.mjs`, `lib/worktree-ops.mjs`):**
   - Raise default `workerCap` from `3` to `5`; copy `*.tsbuildinfo` incremental caches in `hydrateWorktree`.
3. **0-Heartbeat Protocol & High-Context Detach (`SKILL.md`, `hooks/tier-reminder-hook.mjs`):**
   - Drop redundant `*/15` heartbeat guidance while `executor.mjs` is running; warn when entering Tier 3 with `>100K` context.

## Verification Checklist
1. `bash skills/paseo-pipeline/test/run-all.sh` → **865/865 pass** (2026-12-17; includes `test/tier3-v2-lean-contract.test.mjs` and `test/tier3-v2-resilience.test.mjs`).
2. `node skills/paseo-pipeline/profiles-check.mjs --skill skills/paseo-pipeline/SKILL.md --config ~/.paseo/config.json --root . --json` → `ok: true`.
3. `node skills/paseo-pipeline/risk-scan.mjs main --cwd . --working-tree --json` → heuristic flags `concurrency`/`money`/`persistence` (regex/path matches in `freeze-check.mjs`, `executor.mjs`, `worker-check.mjs`, `schema.yaml`); no real auth/money logic. Independent review still pending before any merge to default branch.

## Status (2026-12-17)
- **Wave 1 — done:** `waitPaseoAgentUntilTerminalAsync`, live-agent guard, provider health breaker + role fallbacks, single-source `tasks.md` (`loadValidatedTaskFromChange`), ephemeral test paths, untracked scratch `rm`, `ceshi` self-unlock, adversarial-worktree support.
- **Wave 2 — done except static route/entry check:** v2 lean schema + in-memory acceptance + `--inherit-facts`, `ADVISORY_CONTRACT_BLOAT`, `R0: mechanical`, `Review: adversarial` parallel tester (`executor.mjs` live mode). Route-existence / `SCOPE_ENTRY_GAP` static checks deferred (needs repo-specific route map).
- **Wave 3 — done:** `LEAN_MODEL` + `lean` concurrency policy, `BLOCK_HUB_BOTTLENECK` (v2) / `ADVISORY_HUB_BOTTLENECK` (v1), `ADVISORY_SERIAL_STRICT_PENALTY`, default `workerCap=5`, `.tsbuildinfo` hydration, 0-heartbeat SKILL rule, >100K context detach hint (`tier-reminder-hook.mjs`).
- **Not yet verified:** live end-to-end Paseo run of an adversarial task; `Review: adversarial` has unit coverage only via `finishAdversarialTester` in-process.

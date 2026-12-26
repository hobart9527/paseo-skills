# Tier 2 Tasks

## Design Seams
- **Reused owners:** `pathsOverlap` (`skills/paseo-pipeline/lib/paths.mjs`), `parseTier2Tasks` & `checkContractStructure` (`skills/paseo-pipeline/lib/openspec.mjs`), `buildScorecard` (`skills/paseo-pipeline/lib/scorecard.mjs`), `ControlStateStore` (`plugin/server/state.ts`), `leaseScopesOverlap` (`plugin/server/config.ts`), `wave_dispatch` (`plugin/server/tools.ts`), `auditLeaseTurn` (`plugin/server/watchdog.ts`).
- **Shared interface / seam:** `plan-wave --json` emits `{ ok, errors, advisories, simulatedWaves, maxParallelWidth, speedupRatio, hotspotFiles, implicitConflicts, dispatchTasks }` consumed by `checkContractStructure` and `wave_dispatch({ fromTasks: true })`; plugin server keeps the exact 6-file module list (`config`, `state`, `guards`, `scheduler`, `watchdog`, `tools`) so existing TS transpilation tests require no loader changes.
- **Out of scope:** Merging to `main`, pushing to remote, reloading Paseo plugins, modifying `~/.paseo/harness-metrics.jsonl`, or adding new `.ts` files under `plugin/server/`.

## 1. Wave 1 — Parallel Core Compiler & Runtime Scheduler (Disjoint Leases)

- [x] 1.1 T-01 Deterministic Diamond-DAG `plan-wave` compiler, `openspec.mjs` parsing/checks, and `scorecard.mjs` default repo scoping
  - Wave: 0 (parallel with T-02)
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/lib/wave-plan.mjs, skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/lib/scorecard.mjs, skills/paseo-pipeline/pipeline-run.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs plan-wave --json` and `scorecard --json`
  - Verify with: PIPELINE_TELEMETRY=0 node skills/paseo-pipeline/pipeline-run.mjs plan-wave --cwd . --json && PIPELINE_TELEMETRY=0 node skills/paseo-pipeline/pipeline-run.mjs scorecard --days 7 --json
  - Scenarios: SCEN-DAG-05, SCEN-DAG-06, SCEN-DAG-07

- [x] 1.2 T-02 Runtime DAG scheduler upgrade (validation, atomic Wave 0 `Promise.all`, Critical-Path + fair-share drain, cascade blocking, provider spread, `fromTasks`, delete dead `pickReadyQueuedTasks`)
  - Wave: 0 (parallel with T-01)
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts
  - Entry: Plugin tools `wave_dispatch` and `wave_status`, watchdog `auditLeaseTurn`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck
  - Scenarios: SCEN-DAG-01, SCEN-DAG-02, SCEN-DAG-03, SCEN-DAG-04

## 2. Wave 2 — Integration, Tests, Docs & LOC Pruning

- [x] 2.1 T-03 Add `SCEN-DAG-01..07` tests, update `SCEN-W2A3-06` for `--all-repos`, align docs, and verify `d7.productionLoc <= 13338`
  - Wave: 1
  - Depends on: T-01, T-02
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/test/dag-wave-scheduler.test.mjs, skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs, skills/paseo-pipeline/test/golden-path-scheduler.test.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/architecture/execution-chain-and-invariants.md, docs/architecture/harness-principles-and-north-star.md
  - Entry: CLI `bash skills/paseo-pipeline/test/run-all.sh`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && PIPELINE_TELEMETRY_FILE=/tmp/paseo-dag-verify.jsonl bash skills/paseo-pipeline/test/run-all.sh
  - Scenarios: SCEN-DAG-01, SCEN-DAG-02, SCEN-DAG-03, SCEN-DAG-04, SCEN-DAG-05, SCEN-DAG-06, SCEN-DAG-07

# Proposal: Diamond-DAG 并发编译器与调度算法升级 (`dag-vertical-wave-scheduler`)

## Why

Current wave scheduling in `paseo-pipeline` has four structural gaps:
1. `tasks.md` DAG validation and wave planning are manual: `parseTier2Tasks` ignores `Wave:`/`Role:`/`dependsOnList`, and `checkContractStructure` does not catch cycles, dangling dependencies, duplicate IDs, hotspot bottlenecks, or falsely serialized cross-layer tasks.
2. Runtime `wave_dispatch` validates no graph invariants, launches Wave 0 workers sequentially (`for ... await`) with repeated dirty baselines and single-provider clumping, and `isWaveConcurrentReady` ignores pairwise scope overlaps.
3. Queue drain in `pickReadyQueuedTasksForRepo` is strict FIFO instead of Critical-Path First + worktree fair-share, and upstream lease/dispatch failures leave dependents stranded in `queued` instead of cascade-blocking them.
4. `scorecard` defaults to unscoped global telemetry inside git repos, mixing other repos' rows into local metrics.

## What Changes

- Add pure deterministic Diamond-DAG compiler `skills/paseo-pipeline/lib/wave-plan.mjs` and CLI `pipeline-run.mjs plan-wave`; extend `parseTier2Tasks` and `checkContractStructure` in `lib/openspec.mjs` to enforce DAG validity and verticality/hotspot advisories.
- Upgrade existing `plugin/server/{state,scheduler,tools,watchdog}.ts` (no new `.ts` files) with `"blocked"` state, `validateWaveDag`, conflict-graph `isWaveConcurrentReady`, `assessWaveOverload`, Critical-Path + fair-share queue drain, `preferDifferentFrom` provider spread, shared `precomputedBaseline` + atomic Wave 0 `Promise.all` launch, `fromTasks: true`, and BFS `cascadeBlockDependents`; delete dead `pickReadyQueuedTasks`.
- Default `scorecard` telemetry filtering to current git repo root inside a git repo, add `--all-repos` / `allRepos: true`, and display `filteredOtherRepo=` and `(all-repos)`.
- Trim redundant production lines via One-In-One-Out pruning so `d7.productionLoc <= 13338`, align docs, and add `dag-wave-scheduler.test.mjs` covering `SCEN-DAG-01..07`.

## Non-Goals

- No new `.ts` files in `skills/paseo-pipeline/plugin/server/`.
- No plugin reload, daemon restart, merge to `main`, or `git push`.
- No edits to `~/.paseo/harness-metrics.jsonl` or external repos.

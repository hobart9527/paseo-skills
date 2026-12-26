## ADDED Requirements

### Requirement: Deterministic Diamond-DAG `plan-wave` Compiler and Contract Graph Hard Checks
`parseTier2Tasks` SHALL parse `Wave:`, `dependsOnList`, and optional `Role:`. Pure `lib/wave-plan.mjs` SHALL expose `compileWavePlan` and CLI `plan-wave` wired into `pipeline-run.mjs`. `checkContractStructure` SHALL hard-fail `ERR_DAG_DUPLICATE_ID`, `ERR_DAG_DANGLING_DEP`, and `ERR_DAG_CYCLE` and attach `wavePlan`.

#### Scenario: SCEN-DAG-05 Deterministic plan-wave CLI, task metadata parsing, and contract-check DAG hard errors
- **WHEN** `parseTier2Tasks`, `pipeline-run.mjs plan-wave`, or `checkContractStructure` inspects a `tasks.md` with `Wave:`, `Depends on:`, and `Role:` fields (both valid Diamond DAGs and invalid graphs with duplicate IDs, dangling dependencies, or cycles)
- **THEN** `parseTier2Tasks` extracts `wave`, `dependsOnList`, and `role` while keeping `dependsOn` backwards-compatible; `plan-wave --json` outputs `simulatedWaves`, `maxParallelWidth`, `speedupRatio`, `criticalPathDepth`, `downstreamCount`, and `dispatchTasks` (exiting 1 on DAG errors); and `checkContractStructure` hard-fails `ERR_DAG_DUPLICATE_ID`, `ERR_DAG_DANGLING_DEP`, and `ERR_DAG_CYCLE`

### Requirement: `wave_dispatch({ fromTasks: true })` and Verticality Advisories
`compileWavePlan` SHALL detect pairwise implicit scope conflicts (via `pathsOverlap`) and hotspot files shared by `>=2` otherwise-independent tasks, classify layer buckets excluding docs/`openspec/`, and emit `ADVISORY_FALSE_SERIALIZATION`, `ADVISORY_HOTSPOT_BOTTLENECK`, and `ADVISORY_HORIZONTAL_SINGLE_LAYER`. `wave_dispatch` SHALL accept `fromTasks: true` to compile dispatchable tasks directly from `tasks.md` via `plan-wave --json`.

#### Scenario: SCEN-DAG-06 fromTasks compilation and conflict, hotspot, and false-serialization advisories
- **WHEN** `compileWavePlan` analyzes tasks with shared hotspot files, falsely serialized disjoint cross-layer tasks, or width=1 chains of `>=3` active tasks, OR `wave_dispatch({ fromTasks: true })` runs with `tasks` omitted
- **THEN** `compileWavePlan` emits the corresponding `ADVISORY_HOTSPOT_BOTTLENECK`, `ADVISORY_FALSE_SERIALIZATION`, and `ADVISORY_HORIZONTAL_SINGLE_LAYER` advisories with hotspot file names, and `wave_dispatch({ fromTasks: true })` invokes `plan-wave --json` to populate the wave dispatch batch

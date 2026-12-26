# sdd-contract-enforcement Specification

## Purpose

Close the contract-after-code and hollow-spec gaps in the `paseo-tier2` SDD workflow so that OpenSpec contracts genuinely guide development (`Design Seams`), testing (`Verify with:` + black-box `WHEN/THEN`), and acceptance (`Acceptance:` + UI evidence closure) before production edits begin.

## Requirements

### Requirement: Hard Contract-Before-Code Lock (`pendingSpec`)
When a `size: "spec"` change is started, the worktree binding SHALL carry `pendingSpec: true` until `bind-change <name>` passes validation. While pending, non-`openspec/` edits (except `handoff-progress.md`) SHALL be denied, closure SHALL fail, and `--adopt-existing` SHALL require `PIPELINE_ALLOW_ADOPT_EXISTING=1`.

#### Scenario: SCEN-SCE-01 Block code edits before spec binding
- **WHEN** `change_start({ size: "spec" })` creates a new unbound `feat/*` worktree and a caller attempts to edit `src/foo.mjs` (or run `tier2-verify --closure` or `bind-change --adopt-existing`) before binding passes
- **THEN** `paseo-change-binding.json` has `pendingSpec: true`, `tool-guard-hook` denies the edit with reasonCode `pending_spec_contract`, `openspec/` and `handoff-progress.md` remain writable, `checkSpecClosure` fails with `SPEC_PENDING`, and `bind-change --adopt-existing` fails closed without `PIPELINE_ALLOW_ADOPT_EXISTING=1`.

#### Scenario: SCEN-SCE-02 Successful bind clears pendingSpec lock
- **WHEN** `baseline-facts.md`, `specs/`, and `tasks.md` are completed and `bind-change <name>` passes strict validation and `contract-check`
- **THEN** `paseo-change-binding.json` no longer contains `pendingSpec: true`, and edits to source/test files in the `feat/*` worktree are allowed (unless `strictTdd: true` is set).

### Requirement: Actionable `paseo-tier2` Templates (`Design Seams` and `Acceptance`)
The `paseo-tier2` templates, schema, and `contract-check` SHALL distinguish automated `Verify with:` from real-entry `Acceptance:`, provide a compact `## Design Seams` header in `tasks.md`, and emit non-blocking advisories when multi-task changes omit `## Design Seams` or UI-entry tasks omit `Acceptance:`.

#### Scenario: SCEN-SCE-03 Parse Acceptance field and advise on missing Design Seams or UI Acceptance
- **WHEN** `parseTier2Tasks` and `checkContractStructure` inspect a contract with `## Design Seams` and `Acceptance:` lines vs. one with `>=2` tasks lacking `## Design Seams` or an `Entry: web UI` task lacking `Acceptance:`
- **THEN** `parseTier2Tasks` populates `task.acceptance`, and `checkContractStructure` passes with `ADVISORY_MISSING_DESIGN_SEAMS` / `ADVISORY_MISSING_UI_ACCEPTANCE` only when those sections are absent.

### Requirement: UI Acceptance Closure & Black-Box Contract Fidelity Audit
For non-`strictTdd` changes whose non-deferred tasks declare a UI entry (`web UI` / `browser`), `checkSpecClosure` SHALL require `evidence.json` (with at least one `PASS` scenario entry backed by `command`/`artifact`, or explicit `waiver` reason >=10 chars) before passing closure; the reviewer brief SHALL require flagging white-box component-name restatements and missing negative invariants as `P1 BLOCKED`.

#### Scenario: SCEN-SCE-04 Require UI acceptance evidence or explicit waiver at closure
- **WHEN** `checkSpecClosure` runs on a change containing a non-deferred task with `Entry: web UI`
- **THEN** closure fails with `missingUiAcceptance: true` when `evidence.json` is absent or lacks a valid `PASS` entry or `waiver` (>=10 chars), and succeeds once a valid `evidence.json` entry or waiver is supplied.

#### Scenario: SCEN-SCE-05 Reviewer brief enforces black-box Contract Fidelity and negative invariants
- **WHEN** `brief.mjs tier2-review` renders the reviewer packet
- **THEN** it includes instructions to treat white-box specs that only restate newly created internal component names (or omit negative/retirement invariants) as `P1 BLOCKED`.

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

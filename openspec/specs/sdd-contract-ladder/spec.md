# sdd-contract-ladder Specification

## Purpose

Establish a Progressive Tier 2 SDD Contract Ladder (`Tier 2-Lite` / `Tier 2-Spec`) and close the Enabling Harness plugin loop on top of the single micro-slice execution engine without reintroducing heavy static-DAG Tier 3 orchestration.

**Invariants & Non-Goals (Updated by ADR-0019 — 2026-12-22):**
- **Direct-Worktree primary track, optional isolated slices:** Default work runs directly in 1 `feat/*` worktree (single continuous writer or same-worktree disjoint file-lease waves via `wave_dispatch` with per-agent guard slots and Post-Turn Lease Diff Audit). Isolated `slice_dispatch` -> `slice_land` Merge Train remains available for mutually exclusive environments and `--strict-tdd` `ceshi` Red slices.
- **Lean surface & SSOT:** 2 hard safety hooks (`tool-guard-hook.mjs` + `tool-output-hook.mjs`), 1 OpenSpec schema (`paseo-tier2`), and canonical `plugin/server/{policy,roles}.json` shared across plugin, CLI, and hooks.
- **Safety symmetry, ceremony asymmetry:** Explicit `--contract-none "<reason>"` / `bind-change --none "<reason>"` keeps mechanical/small fixes zero-friction, and `quick-fix` handles Quadrant 3 blocking infra bugs off `main`.
- **No silent fail-open on stale directories:** Branch-level contract binding (`paseo-change-binding.json`) always wins over heuristic directory scanning.

## Requirements

### Requirement: Calibrated Bash Read Guard, Slice Merge Bypass Guard & Three-Tier Step Budget
The local edge hooks SHALL allow bounded short file reads while blocking bare `git merge slice/...` bypasses of guarded slices and escalating runaway worker tool-call counts.

#### Scenario: SCEN-SDD-01 Guard calibration, merge bypass block, and step budget escalation
- **WHEN** a worker runs a bounded Bash pipeline (such as `head -n 80`, `sed -n '1,120p'`, or filtered `rg ... | head -n 40`), OR an orchestrator runs bare `git merge slice/<slug>` for a slice that holds a `paseo-task-guard.json`, OR a worker crosses 60, 90, and 120 tool calls
- **THEN** bounded short Bash reads are allowed without false denial, bare `git merge slice/<slug>` is denied with guidance to use `slice_land` / `land-slice`, and `tool-output-hook.mjs` emits a soft advisory at 60, a strong commit-checkpoint warning at 90, and a telemetry alert (`step_budget_exceeded`) at 120.

### Requirement: Branch-Level Contract Binding
The pipeline SHALL persist explicit per-branch contract bindings (`openspec` change name or explicit `none` with reason) inside `<gitDir>/paseo-change-binding.json` so contract discovery works reliably even when multiple unarchived changes exist in `openspec/changes/`.

#### Scenario: SCEN-SDD-02 Explicit branch binding overrides directory ambiguity
- **WHEN** `pipeline-run.mjs bind-change <name>` (or `--none "<reason>"`) is executed in a linked feature worktree in a repository with multiple unarchived `openspec/changes/` directories
- **THEN** `findOpenSpecChange` resolves the bound change deterministically on that feature branch and on any child slice branched from it, without requiring `--change` on every invocation.

### Requirement: Tier 2-Spec Mandatory Contract Gate
`dispatch-slice` and `tier2-verify` SHALL block silent SDD bypasses when a feature crosses Tier 2-Spec thresholds unless an OpenSpec change is bound or an explicit `contract-none` reason is recorded.

#### Scenario: SCEN-SDD-03 Block silent multi-slice or broad-diff SDD bypass with escape hatch
- **WHEN** `dispatch-slice` dispatches a second slice on a feature branch (or `tier2-verify` checks a branch with `>5` changed source files or newly added `docs/specs/*.md`) without a bound OpenSpec change and without `--contract-none "<reason>"`
- **THEN** the command exits non-zero (`code 45`, `stage: "openspec"`) with actionable `prepare-author` and `bind-change --none` recovery commands; passing `--contract-none "<reason>"` or binding a valid OpenSpec change allows execution immediately.

### Requirement: Deterministic Static R0 Contract Check & Stale Change Hygiene
The pipeline SHALL run a fast (`<500ms`) deterministic `contract-check` over bound `paseo-tier2` contracts, recovering comment/fence-safe SCEN scanning, bidirectional `specs/` ↔ `tasks.md` coverage checks, slice sizing/Wave 0 advisories, and stale unarchived change warnings.

#### Scenario: SCEN-SDD-04 Static R0 catches SCEN coverage gaps and stale unarchived changes
- **WHEN** `pipeline-run.mjs contract-check` (or `dispatch-slice` / `tier2-verify` with a bound change) evaluates a `paseo-tier2` change whose `specs/` declares a `SCEN-*` unclaimed in `tasks.md`, or `tasks.md` claims an undeclared `SCEN-*`, or `specs/` declares duplicate `SCEN-*` IDs (ignoring fenced code blocks and HTML comments)
- **THEN** `contract-check` fails with structured errors listing exact SCEN IDs, emits advisories when a task exceeds 5 source files or shares scope without Wave 0 `Depends on:`, and emits `ADVISE_ARCHIVE_STALE` when more than 3 other unarchived changes exist under `openspec/changes/`.

### Requirement: Task-Targeted JIT Spec Extraction & Living Task Ledger
`readOpenSpecContract` SHALL extract shared Purpose/Invariants context (`## Purpose` and any `Invariants` lines) plus only the exact `### Requirement:` / `#### Scenario: SCEN-*` blocks claimed by `--task`, and `land-slice` SHALL mark the completed task `[x]` in `tasks.md`.

#### Scenario: SCEN-SDD-05 Targeted SCEN extraction avoids truncation and land-slice updates tasks.md
- **WHEN** `dispatch-slice --change <name> --task T-02` prepares a brief for a large spec whose `SCEN-*` for `T-02` appears past byte 8000, and later `land-slice` merges that slice onto its feature branch
- **THEN** the worker brief includes the shared Purpose/Invariants context and the complete `T-02` `SCEN-*` text without truncating it away, and `land-slice` marks `T-02` as `[x]` in `tasks.md` on the target feature branch.

### Requirement: Feature Spec Closure Gate & Bound Auto-Archive
Closing a feature into `<default>` (or running `tier2-verify --closure`) SHALL verify `tasks.md` completion/deferral, report SCEN test traceability advisories, and archive the bound OpenSpec change cleanly on merge.

#### Scenario: SCEN-SDD-06 Closure gate checks task completion, SCEN traceability, and bound archive
- **WHEN** `tier2-verify` runs with `--closure` (or against the default branch) on a bound OpenSpec change with unchecked non-deferred tasks, or `tier2-merge` lands a fully checked change into `<default>`
- **THEN** unchecked non-deferred tasks fail closure verification with exact task IDs, untraced `SCEN-*` IDs in diff tests emit `ADVISORY_SCEN_UNTRACED`, and `tier2-merge` archives the bound change via `openspec archive` and clears `paseo-change-binding.json`.

### Requirement: Spec-Conformance Reviewer Brief Injection
`brief.mjs tier2-review` SHALL automatically inline the bound OpenSpec change's Purpose/Invariants context, declared `SCEN-*` scenarios, and `tasks.md` checklist so `anchasi` audits both safety and specification conformance.

#### Scenario: SCEN-SDD-07 Independent reviewer receives bound OpenSpec scenarios and invariants
- **WHEN** `brief.mjs tier2-review --repo <wt> --base <base>` runs on a branch with a bound OpenSpec change (with or without explicit `--change`)
- **THEN** the rendered reviewer prompt includes a `## Spec Contract & Scenarios` section containing the change's Purpose/Invariants context, declared `SCEN-*` blocks, and task status list.

### Requirement: Plugin Silent-Empty-Exit Circuit Breaker & Contract-Aware Tools
The `paseo-pipeline-control` daemon plugin SHALL detect silent empty-output worker exits on tracked slices, trip a short provider cooldown with failover guidance, forward `contractNone` in `slice_dispatch`, and report `boundChange` in `wave_status`.

#### Scenario: SCEN-SDD-08 Silent empty exit triggers cooldown notification and tools expose contract controls
- **WHEN** a tracked slice worker finishes a turn with `outcome.kind === "completed"`, zero commits ahead of base, clean worktree, zero tool calls, and empty assistant text; OR an orchestrator calls `slice_dispatch` with `contractNone` or `wave_status` on a bound branch
- **THEN** `handleTurnAfter` marks the provider pair in short cooldown, emits `provider_circuit_breaker` telemetry (`silent_empty_exit`), notifies the parent agent with a healthy fallback pair, `slice_dispatch` forwards `--contract-none`, and `wave_status` includes `boundChange`.

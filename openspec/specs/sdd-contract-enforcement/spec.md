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

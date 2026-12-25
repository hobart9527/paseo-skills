# sdd-gate-state-closure Specification

## Purpose

Harden SDD gate state transitions, closure receipts, UI acceptance evidence, baseline facts, and Lite boundary enforcement so that an agent cannot bypass contract-before-code or contract-acceptance invariants through self-service CLI flags, environment variables, self-authored evidence files, or incomplete verify receipts.

## Requirements

### Requirement: Monotonic binding state and no self-service escape hatches
The pipeline SHALL reject CLI or default binding transitions that downgrade or delete an existing OpenSpec binding (pending or validated) to Lite/none or cleared state, while allowing initial pending-to-bound completion for the same change and internal post-merge cleanup.

#### Scenario: SCEN-GSC-01
- **WHEN** a worktree has `pendingSpec: true` or a validated `mode: "openspec"` binding and `bind-change --none` or `bind-change --clear` is run
- **THEN** `pipeline-run.mjs` exits non-zero with reasonCode `BINDING_STATE_LOCKED` and leaves the prior binding intact on disk
- **AND** a subsequent non-openspec code edit is still blocked by the write boundary
- **AND** internal close/archive cleanup after a successful `tier2-merge` still clears bindings

#### Scenario: SCEN-GSC-02
- **WHEN** a worktree has `pendingSpec: true` and `bind-change <name> --adopt-existing --reason <text>` is invoked with `PIPELINE_ALLOW_ADOPT_EXISTING=1` set
- **THEN** `pipeline-run.mjs` still exits with code 48 and `SPEC_PENDING_NO_ADOPT` and does not clear `pendingSpec`
- **AND** Auto-continue prompts in `watchdog.ts` never recommend `--adopt-existing` or `bind-change --none` as a shortcut around missing binding
- **AND** an unbound non-pending feature branch with pre-existing code edits can still use non-env `bind-change <name> --adopt-existing --reason ...` (recorded as `adoptedMidflight` and surfaced as `ADOPTED MID-FLIGHT` in reviewer brief)

### Requirement: Non-forgeable UI acceptance and strictTdd parity
UI task acceptance SHALL require real test SCEN traceability from test files plus either valid non-empty in-repo artifacts or a spec-frozen `Acceptance waiver:` entry, regardless of whether `strictTdd` is enabled.

#### Scenario: SCEN-GSC-03
- **WHEN** `checkSpecClosure` runs for a change with a declared `SCEN-*` absent from all changed test files, and `evidence.json` contains a `PASS` entry with only a `command` string or only an `artifact` path for that `SCEN-*`
- **THEN** that `SCEN-*` remains in `untracedScenarios` and `ok` is `false`
- **AND** `evidence.json` entries without a non-empty existing file `artifact` inside the worktree (outside `openspec/`) never count as UI acceptance evidence

#### Scenario: SCEN-GSC-04
- **WHEN** a `strictTdd: true` binding has an active task with UI `Entry` (`web UI`/`browser`/`e2e`) that has no valid artifact evidence and no spec-locked waiver
- **THEN** `checkSpecClosure` returns `ok: false` with `missingUiAcceptance: true` just like non-strict bindings

#### Scenario: SCEN-GSC-05
- **WHEN** `evidence.json` contains only `waiver: "<self-written text>"` while tests trace all SCEN IDs, and no `- **Acceptance waiver:** <reason>` exists inside the relevant Scenario block of `specs/`
- **THEN** `checkSpecClosure` fails `missingUiAcceptance`
- **AND** when a Scenario block in `specs/` contains `- **Acceptance waiver:** <reason of at least 10 chars>` (protected by `specHash`) for each uncovered UI scenario of UI tasks, UI acceptance passes

### Requirement: Closure-authenticated verify receipts and pre-review closure gate
Verify receipts SHALL explicitly record `closureRequested` and closure-gated consumers SHALL refuse receipts from runs that did not execute closure when an OpenSpec change is in scope.

#### Scenario: SCEN-GSC-06
- **WHEN** `tier2-verify` runs without activating closure (e.g. `--incremental` or non-default base without `--closure`) and writes a PASS receipt
- **THEN** the receipt records `closureRequested: false` and cannot satisfy `slice_review` `pre-review-verify`, `tier2-merge`/`tier2-ship` `shaOk`, or native `pre-merge-commit-gate` closure checks for a bound OpenSpec change
- **AND** a later `tier2-verify --closure` cannot reuse that receipt via cache hit (requires cached `closureRequested === true`)
- **AND** `slice_review` `pre-review-closure` rejects dispatch whenever `contract-check --closure` exits non-zero or reports `closure.ok === false` (including `missingUiAcceptance`), not only when `untracedScenarios` is non-empty

### Requirement: Verified baseline facts and structural contract teeth
`bind-change` SHALL require concrete pre-change `path:line` facts verified against the base tree and reject multi-task contracts missing `Design Seams` or UI tasks missing `Acceptance:`.

#### Scenario: SCEN-GSC-07
- **WHEN** `checkContractStructure` runs with `requireFilledFacts: true` on a `baseline-facts.md` that is missing, lacks the `## Verified Code Facts` header, has only non-`path:line` prose, or cites a file path/line number that does not exist at the base ref
- **THEN** `checkContractStructure` returns `ok: false` with `ERR_EMPTY_BASELINE_FACTS` or `ERR_INVALID_BASELINE_FACTS` and `bind-change` refuses to bind
- **AND** baseline facts citing real files and valid line numbers present at the base ref pass this check

#### Scenario: SCEN-GSC-08
- **WHEN** `checkContractStructure` evaluates a change with `>=2` active (non-deferred) tasks without a `## Design Seams` heading, or an active task with UI `Entry` without a non-empty `Acceptance:` line
- **THEN** it returns `ok: false` with `ERR_MISSING_DESIGN_SEAMS` and/or `ERR_MISSING_UI_ACCEPTANCE` respectively

### Requirement: Lite oversize changes require review
Lite (`mode: "none"`) worktrees whose actual diff exceeds the Lite behavioral envelope SHALL be treated as review-required by risk-scan and all outer-gate consumers.

#### Scenario: SCEN-GSC-09
- **WHEN** a linked worktree bound `mode: "none"` has >5 behavioral source files in its diff or touches `>=2` behavioral scopes
- **THEN** `scanRepo` includes `lite-oversize` in `reviewTriggers` and returns `reviewRequired: true`, so `tier2-verify`, `tier2-merge`, and native pre-push gate require independent review rather than warn-only scale-only passage
- **AND** `mode: "none"` diffs within `<=5` single-scope non-hard-risk files remain `reviewRequired: false` (unless a hard-risk class or oracle trigger fires)

### Requirement: Unified Change-State File with Transparent Legacy Fallback
All CLI, hook, and plugin state readers and writers SHALL converge on `<gitDir>/paseo-change-state.json` (`{ version: 1, binding?, verify?, verifyIncremental?, risk? }`) with atomic temp-file writes, cleanup of superseded legacy files on write, and transparent fallback to legacy individual JSON files (`paseo-change-binding.json`, `paseo-tier2-verify.json`, `paseo-tier2-verify-incremental.json`, `paseo-risk-state.json`) when a key is absent from the unified file.

#### Scenario: SCEN-W2A2-02 Unified change-state round-trip with legacy fallback
- **WHEN** CLI/hooks/plugin read and write `binding`, `verify`, `verifyIncremental`, and `risk` via unified helpers
- **THEN** all four fields round-trip inside `<gitDir>/paseo-change-state.json`, superseded legacy files are cleaned on write, and legacy individual JSON files remain transparently readable when `paseo-change-state.json` is absent.

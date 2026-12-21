# sdd-separation-of-powers Specification

## Purpose

Enforce strict Separation of Powers in Tier 2-Spec SDD (`Spec Author / Human Ratification` vs. `ceshi Immutable Red Oracle` vs. `Implementer` vs. `anchasi Reviewer`) so specification-to-delivery drift is closed mechanically inside the existing micro-slice engine without adding new tracks, hooks, schemas, or CLI subcommands.

**Invariants & Non-Goals:**
- **Zero-bloat pruning discipline (ADR-0015):** Keep 1 OpenSpec schema (`paseo-tier2`), 2 hard hooks (`tool-guard-hook.mjs`, `tool-output-hook.mjs`), and existing CLI/plugin tools (`bind-change`, `slice_dispatch`, `slice_land`, `tier2-verify`, `record-review`, `wave_status`). No new schemas, hooks, or subcommands.
- **Ceremony asymmetry preserved:** `Tier 2-Lite` (`bind-change --none "<reason>"` / `--contract-none "<reason>"`) remains unaffected for single-slice mechanical refactors.
- **Cross-provider enforcement:** Spec freeze, `ceshi` Red oracle, immutable test lock, hard SCEN closure, and `HUMAN_ACCEPT` protection are enforced in shared `lib/` and plugin layers (not only Claude Code hooks).
- **Single ratified truth:** On `Tier 2-Spec`, the human ratifies `openspec/changes/<name>/` itself; no chat-to-Spec rewrite or post-hoc Spec backfill is permitted.

## Requirements

### Requirement: Spec-Before-Code and Frozen Spec Hash Binding

`bind-change <name>` SHALL refuse on a feature branch if non-`openspec/` source files are already modified ahead of `<default>` (`code 47`, `SPEC_AFTER_CODE`), and SHALL record a checkbox-normalized `specHash` in `paseo-change-binding.json`. `dispatch-slice` and `tier2-verify` SHALL fail (`code 47`, `SPEC_DRIFT`) if live `specHash` diverges.

#### Scenario: SCEN-SOP-01 Post-hoc spec binding and silent spec drift are blocked

- **WHEN** `bind-change <name>` runs on a feature branch that already has non-`openspec/` source modifications ahead of `<default>`, OR a bound `spec.md` / task declaration is edited after `bind-change <name>` without explicit re-binding
- **THEN** `bind-change` exits non-zero (`code 47`, `SPEC_AFTER_CODE`) for pre-existing source edits; after clean binding, `land-slice` ticking `[ ]` to `[x]` keeps `specHash` valid, whereas editing `specs/` or task definitions causes `dispatch-slice` and `tier2-verify` to fail (`code 47`, `SPEC_DRIFT`)

### Requirement: Independent `ceshi` Red Acceptance Test Gate

`dispatch-slice` and plugin `slice_dispatch` SHALL accept `role: "ceshi"` for test-only (`isTestPath`) Red oracle slices. `land-slice` for a `ceshi` slice SHALL verify test-only scope, claimed `SCEN-*` traceability, and non-zero Red test failure (rejecting exit 0 as `RED_TEST_PASSED_PREMATURELY`), then persist landed paths in `binding.immutableTests`.

#### Scenario: SCEN-SOP-02 `ceshi` lands verified Red tests and rejects non-test edits or fake passing tests

- **WHEN** `dispatch-slice --role ceshi` receives a non-test file in `--scope`, OR `land-slice` attempts to land a `ceshi` slice whose Red verify command exits 0 (premature pass), OR `land-slice` lands a `ceshi` slice whose test-only diff traces claimed `SCEN-*` IDs and exits non-zero on real test assertions
- **THEN** non-test scope is rejected (`code 2`), premature exit 0 is rejected (`RED_TEST_PASSED_PREMATURELY`), and a genuine Red slice lands onto the feature branch with its test file paths recorded in `paseo-change-binding.json.immutableTests`

### Requirement: Red-Before-Code and Immutable Test Lock for Implementers

On a bound `Tier 2-Spec` change, implementer dispatch (`gongbu`/`gaogong`/`jiangzuo`) SHALL fail (`code 48`, `RED_ORACLE_REQUIRED`) until `binding.immutableTests` is non-empty, SHALL reject `--scope` overlapping `immutableTests` (`IMMUTABLE_TEST_IN_SCOPE`), and SHALL lock `immutableTests` in `paseo-task-guard.json.immutablePaths` and `land-slice` audit (`code 42`).

#### Scenario: SCEN-SOP-03 Implementers cannot start before Red tests land or modify locked Red tests

- **WHEN** `dispatch-slice --role gongbu` runs on a bound `Tier 2-Spec` branch with empty `immutableTests`, OR runs with an `immutableTests` file in `--scope`, OR a non-`ceshi` worker modifies an immutable test file via tool/shell/commit
- **THEN** dispatch fails with `code 48` (`RED_ORACLE_REQUIRED` / `IMMUTABLE_TEST_IN_SCOPE`), `paseo-task-guard.json` locks `immutablePaths` against in-flight edits, and `land-slice` rejects any out-of-band modification (`code 42`); meanwhile a `ceshi` slice remains permitted to amend test files and `Tier 2-Lite` (`--contract-none`) is unaffected

### Requirement: Closure Enforces Hard SCEN Traceability and Frozen Spec Integrity

`checkSpecClosure` (`lib/openspec.mjs`) and `tier2-verify --closure` SHALL treat any declared `SCEN-*` absent from diff tests (`untracedScenarios.length > 0`) as a blocking `FAIL` rather than an advisory, SHALL require the live `specHash` to match the frozen binding, and SHALL require all `binding.immutableTests` files to remain present on disk and pass GREEN under closure verification.

#### Scenario: SCEN-SOP-04 Untraced SCEN IDs or missing immutable Red tests fail closure

- **WHEN** `tier2-verify --closure` runs on a bound OpenSpec change with all tasks marked `[x]` but at least one declared `SCEN-*` missing from diff test files, OR an `immutableTests` file deleted, OR `specHash` drifted
- **THEN** `checkSpecClosure` returns `ok: false` and `tier2-verify --closure` exits non-zero (`verdict: "FAIL"`) citing the exact untraced `SCEN-*` IDs or integrity violation

### Requirement: Orchestrator Cannot Directly Edit Non-Spec Code on Bound Feature Branches

On a linked feature worktree with a bound `Tier 2-Spec` change (`mode: "openspec"`) and no active slice worker guard, `tool-guard-hook.mjs` (`Write|Edit|MultiEdit|NotebookEdit`) and `bash-guard.mjs` (mutating shell commands) SHALL deny edits to any path outside `openspec/` (`orchestrator_direct_code_edit`), forcing all test and source edits through `slice_dispatch`. Primary checkouts and `Tier 2-Lite` (`mode: "none"`) branches remain unrestricted.

#### Scenario: SCEN-SOP-05 Direct orchestrator source edits on a bound feature worktree are denied

- **WHEN** an orchestrator invokes `Write`/`Edit` or mutating `Bash` targeting a source or test file outside `openspec/` inside a linked feature worktree bound to an OpenSpec change
- **THEN** `tool-guard-hook.mjs` denies the call with reason code `orchestrator_direct_code_edit` directing execution through `slice_dispatch`, while allowing edits under `openspec/` and leaving `Tier 2-Lite` (`mode: "none"`) worktrees unblocked

### Requirement: AI Agents Cannot Self-Sign `HUMAN_ACCEPT` Review Verdicts

`tool-guard-hook.mjs` SHALL hard-deny any Bash command invoking `record-review` with `HUMAN_ACCEPT` (`ai_human_accept_forbidden`). Independently in `lib/review-record.mjs`, `recordReview({ verdict: "HUMAN_ACCEPT" })` SHALL fail cross-provider unless invoked from a genuine interactive human terminal (`stdin.isTTY` with no agent runtime environment markers such as `PASEO_AGENT_ID`, `CLAUDECODE`, `CODEX_THREAD_ID`, or `ANTIGRAVITY_CONVERSATION_ID`).

#### Scenario: SCEN-SOP-06 Agent invocation of `HUMAN_ACCEPT` is blocked in both hook and CLI

- **WHEN** an agent attempts `pipeline-run.mjs record-review --verdict HUMAN_ACCEPT ...` via Claude Bash hook OR directly via CLI from a non-TTY / agent environment
- **THEN** `tool-guard-hook.mjs` denies the command (`ai_human_accept_forbidden`) and `recordReview` throws a clear human-terminal-only error without appending to `paseo-reviews.jsonl`; `PASS`/`BLOCKED`/`INCOMPLETE` recording by reviewers continues working unchanged

### Requirement: Control Plane Plugin and Authoritative Docs Alignment

`plugin/server/tools.ts` (`slice_dispatch`) SHALL accept `role: "ceshi"` and `wave_status` SHALL report `specFrozen` and `immutableTests` under `boundChange`. Authoritative runtime docs (`SKILL.md`, `openspec-schema-tier2/schema.yaml`, `docs/tier2-contract.md`, `docs/ARCHITECTURE.md`, and `docs/adr/0018-sdd-separation-of-powers-and-immutable-red-oracle.md`) SHALL reflect the three-power SDD loop with zero legacy contradiction.

#### Scenario: SCEN-SOP-07 Plugin exposes `ceshi` dispatch and `wave_status` contract state cleanly

- **WHEN** an orchestrator calls `slice_dispatch` with `role: "ceshi"` or calls `wave_status` on a bound `Tier 2-Spec` feature branch, and the full `paseo-pipeline` test suite runs
- **THEN** `slice_dispatch` forwards `--role ceshi`, `wave_status` reports `boundChange` with `specFrozen` and `immutableTests`, all docs/ADR-0018 match the code, and `bash skills/paseo-pipeline/test/run-all.sh` passes 100%

### Requirement: Hermetic Write, Glob, and Bash Guard Confinement
`tool-guard-hook.mjs`, `lib/hook-core.mjs`, and `lib/bash-guard.mjs` SHALL enforce caller-worktree guards on cross-worktree absolute `Write`/`Edit` paths, fix `**` glob matching, block guarded-worker shell write escapes and `$VAR` targets, use `pathsOverlap` for `immutablePaths`, and avoid false `orchestrator_direct_code_edit` denials.

#### Scenario: SCEN-P0-01 Cross-worktree Write/Edit escape and broken glob scopes are blocked
- **WHEN** a guarded worker in a linked slice worktree invokes `Write`/`Edit` with an absolute path targeting the primary checkout or a sibling worktree, OR `isPathWithinScopes` evaluates a `**` glob scope such as `src/**/*.mjs`
- **THEN** `tool-guard-hook.mjs` denies the cross-worktree write using the caller worktree's `paseo-task-guard.json`, and `isPathWithinScopes` matches nested paths (`src/a/b/c.mjs`) while rejecting non-matching extensions (`src/a/b/c.txt`)

#### Scenario: SCEN-P0-02 Guarded worker Bash write escapes are blocked and immutablePaths overlaps enforced
- **WHEN** a guarded worker executes `patch`, `perl -i`, `truncate`, `git apply`, `git checkout -- <file>`, `git restore <file>`, or writes/removes `$TARGET` (`echo x > $FILE`, `rm $TARGET`), OR runs `rm` on a directory overlapping `immutablePaths`
- **THEN** `assessBashWriteEscape` denies the command with a guard violation reason code

#### Scenario: SCEN-P0-03 Bound orchestrator legitimate operations avoid false direct-edit blocks
- **WHEN** an orchestrator on a bound `Tier 2-Spec` feature worktree runs `git push`, writes `handoff-progress.md`, runs `git restore openspec/changes/foo/tasks.md`, or edits a file outside the worktree
- **THEN** `tool-guard-hook.mjs` and `assessBashWriteEscape` do NOT falsely deny with `orchestrator_direct_code_edit`, while direct edits to `src/` or `test/` inside the bound worktree remain denied

### Requirement: Read-Only Role Failover Cannot Escalate modeId
When failover resolves a healthy fallback profile for a read-only role (`chanpin`, `anchasi`), neither `hooks/tool-guard-hook.mjs` nor `plugin/server/guards.ts` SHALL overwrite `modeId` with a write-role `modeId` (`auto`, `accept-edits`, `bypasspermissions`, `full-access`).

#### Scenario: SCEN-P0-04 Read-only role failover preserves non-write modeId in hook and plugin
- **WHEN** `chanpin` or `anchasi` primary provider is cooling down and failover selects a fallback profile whose `modeId` is a write mode (such as `auto` or `full-access`)
- **THEN** both `hooks/tool-guard-hook.mjs` and `plugin/server/guards.ts` switch the provider/model pair without escalating `modeId` to a write mode

### Requirement: Closure Immutable Test Integrity and Single Spec Digest (One-In, One-Out)
`tier2-verify.mjs` SHALL reuse `computeSpecHash` (retiring `computeContractDigest`), reject static verify commands from satisfying `commandCoversImmutable`, treat default-branch 40-char SHA bases as closure, and recognize matching non-JS broad runners for immutable tests while keeping strict JS bare `npm test` checks.

#### Scenario: SCEN-P0-07 Closure rejects static commands, SHA base bypass, and duplicate digest
- **WHEN** `tier2-verify --closure` runs with a static command (`node --check test/a.test.mjs`) targeting an immutable test, OR `tier2-verify` is given a 40-char SHA pointing to the default branch commit, OR a non-JS repo runs `cargo test`/`go test`/`pytest` covering immutable tests
- **THEN** static commands do not satisfy `commandCoversImmutable`, SHA default-branch base triggers closure checks, non-JS runners avoid false `IMMUTABLE_TEST_UNVERIFIED`, and `tier2-verify.mjs` delegates contract hashing to `computeSpecHash` with `computeContractDigest` removed

### Requirement: Unbound ceshi Slice Never Forges Change Binding
`dispatchSlice` and `landSlice` SHALL NOT fabricate `guard.change` or `paseo-change-binding.json` from `cleanSlug` when no real OpenSpec change is bound.

#### Scenario: SCEN-P0-11 Unbound ceshi slice preserves clean binding state
- **WHEN** a `role: "ceshi"` slice runs and lands without a bound OpenSpec change
- **THEN** `paseo-task-guard.json.change` is `null` and `paseo-change-binding.json` is NOT created with a fabricated `cleanSlug` change name

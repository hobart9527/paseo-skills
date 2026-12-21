# ADR-0018: SDD Separation of Powers & Immutable `ceshi` Red Oracle

- **Status:** Accepted (extends [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md), [ADR-0016](0016-tier2-progressive-sdd-ladder-and-plugin-closure.md), and [ADR-0017](0017-golden-path-hardening-async-review-and-pruning.md))
- **Date:** 2026-12-20
- **Scope:** `skills/paseo-pipeline/{lib,hooks,plugin,openspec-schema-tier2,SKILL.md}`, `docs/{tier2-contract,ARCHITECTURE}.md`

## Context

Even with branch-level OpenSpec binding ([ADR-0016](0016-tier2-progressive-sdd-ladder-and-plugin-closure.md)) and hardened micro-slice landing ([ADR-0017](0017-golden-path-hardening-async-review-and-pruning.md)), a single actor could still weaken SDD mechanically in five ways:
1. Binding a spec *after* writing production code on a feature branch.
2. Silently editing frozen `specs/` or task definitions mid-implementation.
3. Dispatching implementers before real failing acceptance tests exist, or letting implementers weaken the tests meant to grade them.
4. Closing a change with untraced `SCEN-*` IDs (advisory-only closure) or missing acceptance test files.
5. Bypassing slices via direct orchestrator edits on a bound feature worktree, or self-signing `HUMAN_ACCEPT` from an agent process.

## Decision

Enforce strict **Separation of Powers** inside the existing single micro-slice track with **zero** new schemas, hooks, CLI subcommands, or MCP tools (preserving [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md) pruning discipline and `Tier 2-Lite` opt-out asymmetry):

1. **Spec-Before-Code & Checkbox-Normalized `specHash` (`lib/openspec.mjs`, `pipeline-run.mjs`, `tier2-verify.mjs`):**
   - `bind-change <name>` refuses (`code 47`, `SPEC_AFTER_CODE`) on a feature branch when non-`openspec/` files are already modified ahead of `<default>`.
   - `computeSpecHash(dir)` hashes `specs/**/*.md` plus checkbox-normalized `tasks.md` (`- [x]` -> `- [ ]`) into `paseo-change-binding.json.specHash`. Ticking completed tasks preserves the hash; editing specs/scenarios/task definitions fails `dispatch-slice` and `tier2-verify` (`code 47`, `SPEC_DRIFT`).
2. **Independent `ceshi` Red Oracle & Immutable Test Lock (`lib/slice-dispatch.mjs`, `lib/merge-ops.mjs`, `plugin/server/tools.ts`):**
   - `dispatch-slice` and plugin `slice_dispatch` accept `role: "ceshi"` for test-only (`isTestPath`) slices (non-test scope fails `code 2`).
   - `land-slice` for `ceshi` enforces test-only diff, claimed `SCEN-*` traceability, and genuine non-zero Red failure (exit `0` rejected as `RED_TEST_PASSED_PREMATURELY`; missing deps rejected as env fault), then `--ff-only` lands and records landed paths in `binding.immutableTests`.
   - On bound `Tier 2-Spec` changes, implementers (`gongbu`/`gaogong`/`jiangzuo`) fail `code 48` (`RED_ORACLE_REQUIRED`) until `binding.immutableTests` is non-empty, fail `code 48` (`IMMUTABLE_TEST_IN_SCOPE`) if scope overlaps `immutableTests`, lock them in `paseo-task-guard.json.immutablePaths`, and fail `land-slice` (`code 42`) on out-of-band modification. `ceshi` remains permitted to amend tests.
3. **Hard `SCEN-*` & Frozen-Integrity Closure (`lib/openspec.mjs`, `tier2-verify.mjs`):**
   - `checkSpecClosure` and `tier2-verify --closure` hard-fail on any untraced `SCEN-*`, any deleted `immutableTests` file, or any drifted `specHash`, and ensure immutable tests run GREEN.
4. **Orchestrator Direct-Edit Lock & `HUMAN_ACCEPT` Guard (`lib/hook-core.mjs`, `lib/bash-guard.mjs`, `hooks/tool-guard-hook.mjs`, `lib/review-record.mjs`):**
   - On linked feature worktrees with `mode: "openspec"` and no active slice guard, edits/mutating Bash outside `openspec/` are denied (`orchestrator_direct_code_edit`). Primary checkouts, guarded slice worktrees, and `Tier 2-Lite` (`mode: "none"`) remain unrestricted.
   - `tool-guard-hook.mjs` denies `record-review ... HUMAN_ACCEPT` (`ai_human_accept_unconfirmed`) when `--reason` is missing, `<10` chars, or a bare continuation word (`继续`/`ok`/`continue`/`accepted`), and `recordReview({ verdict: "HUMAN_ACCEPT" })` enforces the same rule cross-provider. No terminal-switching `isTTY` lock: after the user explicitly chooses Accept in chat, the agent can record `HUMAN_ACCEPT` with `--reason` quoting that decision.
   - When the default `1+1` budget (2 `BLOCKED` verdicts) is exhausted, `slice_review` (`extraRound: true`) / `brief.mjs --snapshot --extra-round` / `record-review --extra-round` allow **1 user-approved extra delta review round** strictly on a new commit SHA distinct from prior `BLOCKED` commits (hard cap: max 3 `BLOCKED` rounds).

## Consequences

- Closes spec-to-delivery drift cross-provider inside shared `lib/` and plugin layers without adding new ceremony to `Tier 2-Lite` (`--contract-none` / `bind-change --none`).
- Plugin `wave_status` exposes `boundChange.specFrozen` and `boundChange.immutableTests` directly to orchestrators.
- **30-Day Kill Criterion:** Track `SPEC_AFTER_CODE`, `SPEC_DRIFT`, `RED_ORACLE_REQUIRED`, `RED_TEST_PASSED_PREMATURELY`, `orchestrator_direct_code_edit`, and `ai_human_accept_unconfirmed` outcomes; prune or simplify any rule with `>20%` override rate or zero true positives over 30 active days.

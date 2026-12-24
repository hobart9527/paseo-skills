# Baseline Facts

- Generated: 2026-12-24T21:28:40.903Z | Change: `review-turn-yield` | Branch: `feat/review-turn-yield` | HEAD: `e39e91a28b22` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `harness-hardening` (openspec/specs/harness-hardening/spec.md): Harden the Paseo micro-slice golden path, eliminate control-plane deadlocks and blind spots, bring independent review into the 1-hop async plugin control plane, and prune high-friction or dead harness code without losing hard safety invariants. - **Invariants:** Hard safety boundaries (scope lock, non-default landing, 1+1 review budget, cross-provider diff-scope audit, no self-review) remain enforced. Default branch merges and destructive branch deletions remain human-gated.
- `intent-scoped-golden-path` (openspec/specs/intent-scoped-golden-path/spec.md): Harden the ADR-0019 Direct-Worktree Golden Path into an intent-scoped Phase delivery sequence: enforce `tasks.md` closure and `tier2-verify` before final `slice_review`, add watermarked incremental Phase checkpoint reviews that never bypass final outer-gate signoff, self-heal missed async reviewer completions in the watchdog, keep `Auto-continue` strictly inside feature-branch execution, and block non-reviewer self-signed `PASS` recordings.
- `sdd-contract-ladder` (openspec/specs/sdd-contract-ladder/spec.md): Establish a Progressive Tier 2 SDD Contract Ladder (`Tier 2-Lite` / `Tier 2-Spec`) and close the Enabling Harness plugin loop on top of the single micro-slice execution engine without reintroducing heavy static-DAG Tier 3 orchestration. **Invariants & Non-Goals (Updated by ADR-0019 — 2026-12-22):** - **Direct-Worktree primary track, optional isolated slices:** Default work runs directly in 1 `feat/*` worktree (single continuous writer or same-worktree disjoint file-lease waves via `wave_dispatch` with per-agent guard slots and Post-Turn Lease Diff Audit). Isolated `slice_dispatch` -> `slice_land` Merge Train remains available for mutually exclusive environments and `--strict-tdd` `ceshi` Red slices. - **Lean surface & SSOT:** 2 hard safety hooks (`tool-guard-hook.mjs` + `tool-output-hook.mjs`), 1 OpenSpec schema (`paseo-tier2`), and canonical `plugin/server/{policy,roles}.json` shared across plugin, CLI, and hooks. - **Safety symmetry, ceremony asymmetry:** Explicit `--contract-none "<reason>"` / `bind-chang... [truncated]
- All other IDs: `living-spec-constitution`, `sdd-contract-enforcement`, `sdd-gate-state-closure`

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/tools.ts:1245-1263` returns dispatch identity but not a turn handoff in structured content.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:275-313` marks completed before notifying and cuts the BLOCKED report to 400 characters. `skills/paseo-pipeline/plugin/server/merge-train.ts:84-91` catches queue errors without retry.
- `skills/paseo-pipeline/lib/bash-guard.mjs:465-478` detects sleep but misses standalone Node timers.

## Affected Existing Tests
- `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs:283` exercises real snapshot release and missed-completion recovery.

## Project Domain Constitution

context:
  paseo-skills domain constitution (permanent ADRs).
  ADR-0015 zero-bloat pruning discipline: one schema (paseo-tier2), two hard hooks, lean telemetry, zero-friction Tier 2-Lite.
  ADR-0019 direct-worktree golden path (amends ADR-0018): 1 Change = 1 feat/* worktree by default, enabling inner loop (amend-change for <=2 same-target refinements, same-worktree disjoint file-lease concurrency), strict feat->main outer gate (tier2-verify --closure + RSS watchdog + risk-scan + heterogeneous anchasi + human-only HUMAN_ACCEPT).
  Opt-in separation of powers: pass --strict-tdd (strict_tdd: true) for mandatory ceshi Red-first separation and orchestrator edit lock on high-determinism backend/money/protocol invariants; locked immutableTests stay protected whenever present.
rules:
  specs:
    - Inspect existing capabilities in openspec/specs/ first; reuse them with MODIFIED/REMOVED deltas, never duplicate names.
    - Record explicit retirement/negative invariants so acceptance tests assert removals too.
  tasks:
    - Keep one schema and two hard hooks; prefer cohesive vertical tasks on one feat/* worktree over artificial micro-slicing.
    - Never split review-fix or 1-3 file bugfixes into parallel slices; preserve outer-gate verification in every Verify with command.

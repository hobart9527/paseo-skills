# Baseline Facts

- Generated: 2026-12-21T13:32:59.481Z | Change: `ordinary-session-concurrency` | Branch: `feat/ordinary-session-concurrency` | HEAD: `a434a875c291` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `harness-hardening` (openspec/specs/harness-hardening/spec.md): Harden the Paseo micro-slice golden path, eliminate control-plane deadlocks and blind spots, bring independent review into the 1-hop async plugin control plane, and prune high-friction or dead harness code without losing hard safety invariants. - **Invariants:** Hard safety boundaries (scope lock, non-default landing, 1+1 review budget, cross-provider diff-scope audit, no self-review) remain enforced. Default branch merges and destructive branch deletions remain human-gated.
- `living-spec-constitution` (openspec/specs/living-spec-constitution/spec.md): Upgrade `paseo-tier2` from single-change contracts into a zero-friction Living Spec workflow aligned with OpenSpec 2.4.1 by surfacing existing capabilities before authoring, injecting project-level domain constitutions from `openspec/config.yaml`, and validating schema/delta hygiene without adding blocking ceremony. **Invariants & Non-Goals:** - **Zero execution friction:** Missing `openspec/specs/` or missing `openspec/config.yaml` MUST fail-open silently with zero errors or new blocking gates. - **ADR-0015 pruning discipline:** Keep 1 schema (`paseo-tier2`), 2 hard hooks, and existing CLI/plugin commands; do NOT switch to 4-artifact `spec-driven`, `store`/`workset`, or prompt-only `lifecycle` hooks for safety gates. - **Lean prompt budget:** Injected capability inventories and project constitutions MUST be bounded (`<=2400B` each) to preserve prompt cache efficiency.
- `sdd-contract-ladder` (openspec/specs/sdd-contract-ladder/spec.md): Establish a Progressive Tier 2 SDD Contract Ladder (`Tier 2-Lite` / `Tier 2-Spec`) and close the Enabling Harness plugin loop on top of the single micro-slice execution engine without reintroducing heavy static-DAG Tier 3 orchestration. **Invariants & Non-Goals:** - **Single execution engine:** All concurrent slices continue using the single micro-slice track (`slice_dispatch` -> worker -> `tier2-verify` -> `slice_land`), 2 hard safety hooks (`tool-guard-hook.mjs` + `tool-output-hook.mjs`), and 1 OpenSpec schema (`paseo-tier2`). - **Lean surface:** Keep core pipeline changes modular, zero-dependency, and fast (`contract-check` `<500ms`); do not reintroduce `executor.mjs`, `fanout`, soft hook...

## Verified Code Facts

## Affected Existing Tests

## Project Domain Constitution

context:
  paseo-skills domain constitution (permanent ADRs).
  ADR-0015 zero-bloat pruning discipline: one schema (paseo-tier2), two hard hooks, zero new tracks or subcommands, zero-friction Tier 2-Lite.
  ADR-0018 separation of powers: frozen checkbox-normalized specHash, ceshi-only immutable Red oracle tests, no orchestrator direct code edits on bound Tier 2-Spec worktrees, human-only HUMAN_ACCEPT, cross-provider enforcement.
rules:
  specs:
    - Inspect existing capabilities in openspec/specs/ first; reuse them with MODIFIED/REMOVED deltas, never duplicate names.
    - Record explicit retirement/negative invariants so ceshi Red tests assert removals too.
  tasks:
    - Keep one schema and two hard hooks; add no new tracks or subcommands.
    - Preserve separation of powers in every task Verify with command.

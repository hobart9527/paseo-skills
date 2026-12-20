# ADR-0016: Tier 2 Progressive SDD Ladder & Plugin Closure

- **Status:** Accepted (extends [ADR-0013](0013-fast-feedback-living-specs-and-emergent-slices.md) and [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md))
- **Date:** 2026-12-20
- **Scope:** `skills/paseo-pipeline/{lib/openspec.mjs,lib/slice-dispatch.mjs,brief.mjs,plugin/}`, `docs/tier2-*.md`, `docs/adr/README.md`

## Context

ADR-0015 consolidated Tier 2 onto one micro-slice track and a single lean contract, but left three gaps:
1. **Ceremony symmetry without an escape hatch:** Requiring an OpenSpec change for every edit adds friction to mechanical refactors, while allowing prose-only specs lets multi-slice and cross-layer work silently bypass SDD.
2. **Ambiguous contract discovery:** Multiple unarchived directories under `openspec/changes/` made auto-detection guess, and large specs truncated task-specific `SCEN-*` context out of worker briefs.
3. **Review and plugin blind spots:** `anchasi` received diff/risk context without the bound Specification scenarios, parents could poll forever after 1-hop dispatch, and a provider returning a silent empty turn left the slice stuck.

## Decision (Option B: Tier 2-Lite / Tier 2-Spec Ladder)

1. **Two-lane Tier 2 ladder, one execution engine:** Keep the single micro-slice engine (`slice_dispatch` -> worker -> `tier2-verify` -> `slice_land`), 2 hard hooks, and `paseo-tier2` schema.
   - **Tier 2-Lite:** Mechanical edits, single-slice refactors, and small changes opt out explicitly via `bind-change --none "<reason>"` or `--contract-none "<reason>"` (also exposed as plugin `slice_dispatch.contractNone`).
   - **Tier 2-Spec:** Multi-slice, broad-diff, `docs/specs/`-touching, or cross-layer behavior/data-model/state-machine changes must bind an authored `paseo-tier2` OpenSpec change before code; prose-only `docs/specs/*.md` never satisfies the gate.
2. **Deterministic branch-level binding:** `<gitDir>/paseo-change-binding.json` records `openspec <name>` or `none <reason>`, overrides ambiguous `openspec/changes/` directories, and is inherited by slice worktrees.
3. **Static R0 `contract-check`:** Fast deterministic validation of comment/fence-safe `SCEN-*` declaration vs. `tasks.md` coverage, duplicate IDs, sizing/Wave-0 advisories, and stale unarchived change warnings; failures block dispatch/verify with exact IDs.
4. **JIT context and living task ledger:** Task-targeted extraction injects shared Purpose/Invariants plus only the claimed `SCEN-*` blocks; `land-slice` marks the completed task `[x]`; closure verifies unchecked non-deferred tasks and SCEN test traceability, and bound merge archives the change and clears the binding.
5. **Reviewer Spec-Conformance injection:** `brief.mjs tier2-review` auto-discovers the bound/active change and appends `## Spec Contract & Scenarios` (Purpose/Invariants, declared SCEN IDs, tasks checklist) so `anchasi` audits Safety and Spec-Conformance together.
6. **Plugin loop closure:** Watchdog classifies completed 0-commit clean slices with 0 tool calls and empty assistant text as `silent_empty_exit` (5-minute provider cooldown, failed slice, parent notification with healthy fallback); clean non-`autoLand` completions wake the parent via queued summary; `wave_status` reports `boundChange`.

## Kill Criteria

- **14-day check:** If Tier 2-Lite explicit opt-out / `Tier 2-Spec` adoption shows `<5%` use on qualifying work, or override rate is `>20%`, simplify or retire the affected gate instead of adding checks.
- **30-day check:** If `contract-check` + reviewer injection catch `0` real defects or adoption stays `<5%`, or if `silent_empty_exit` trips `0` true positives / `>20%` false trips, delete that mechanism and keep only the documentation rule.

## Consequences

- Mechanical slices remain zero-friction while multi-slice/risky work cannot silently skip SDD; reviewers receive complete specification context; plugin-driven 1-hop dispatch no longer strands parent agents on completion or silent empty exits.

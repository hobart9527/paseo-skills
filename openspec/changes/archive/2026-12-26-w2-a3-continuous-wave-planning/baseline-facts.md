# Baseline Facts

- Generated: 2026-12-26T00:26:58.126Z | Change: `w2-a3-continuous-wave-planning` | Branch: `feat/w2-a3-continuous-wave-planning` | HEAD: `0912f57c3044` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `sdd-contract-ladder` (openspec/specs/sdd-contract-ladder/spec.md): Establish a Progressive Tier 2 SDD Contract Ladder (`Tier 2-Lite` / `Tier 2-Spec`) and close the Enabling Harness plugin loop on top of the single micro-slice execution engine without reintroducing heavy static-DAG Tier 3 orchestration. **Invariants & Non-Goals (Updated by ADR-0019 — 2026-12-22):** - **Direct-Worktree primary track, optional isolated slices:** Default work runs directly in 1 `feat/*` worktree (single continuous writer or same-worktree disjoint file-lease waves via `wave_dispatch` with per-agent guard slots and Post-Turn Lease Diff Audit). Isolated `slice_dispatch` -> `slice_land` Merge Train remains available for mutually exclusive environments and `--strict-tdd` `ceshi` Red slices. - **Lean surface & SSOT:** 2 hard safety hooks (`tool-guard-hook.mjs` + `tool-output-hook.mjs`), 1 OpenSpec schema (`paseo-tier2`), and canonical `plugin/server/{policy,roles}.json` shared across plugin, CLI, and hooks. - **Safety symmetry, ceremony asymmetry:** Explicit `--contract-none "<reason>"` / `bind-change --none "<reason>"` keeps mechanical/small fixes zero-friction, and `quick-fix` handles Quadrant 3 blocking infra bugs off `main`. - **No silent fail-open on stale directories:** Branch-level contract binding (`paseo-change-binding.json`) always wins over heuristic directory scanning.
- `wave1-high-roi-gaps` (openspec/specs/wave1-high-roi-gaps/spec.md): Strengthen Wave 1 harness quality and observability by separating independent review into Spec/Contract compliance and Engineering/Safety quality stages, adding sub-500ms deterministic feedforward contract linters, and wiring real Paseo SDK `AgentUsage` telemetry end-to-end into `scorecard` and `proof-of-work`. **Invariants & Non-Goals:** - Review output lines 1–3 (`PASS|BLOCKED|INCOMPLETE`, exact advisory disclaimer, `Counts: P0=<n> P1=<n> P2=<n>`) and `Recheck Delta Scope` MUST remain unchanged and 100% compatible with existing parsers. - Mechanical linters MUST be deterministic...
- All other IDs: `harness-hardening`, `harness-scorecard-and-principles`, `intent-scoped-golden-path`, `living-spec-constitution`, `paseo-scheduler-plane`, `sdd-contract-enforcement`, `sdd-gate-state-closure`, `sdd-separation-of-powers`

## Verified Code Facts

- `skills/paseo-pipeline/lib/bash-guard.mjs:466-481` — `isBusyWaitPolling(command)` only matches standalone `sleep >= 15` and empty-callback `node -e 'setTimeout(()=>{}, >=15000)'`, allowing `setTimeout(()=>console.log(...), 120000)`, `Atomics.wait(..., >=15000)`, and Python `time.sleep(>=15)` busy-wait bypasses.
- `skills/paseo-pipeline/plugin/server/tools.ts:478-496` — `wave_dispatch` returns completion-wakeup prose for single-task (`chanpin` or writer) and batch dispatches without the structured `nextAction: "yield_turn"`, `resume: "automatic"`, `requiresUserInput: false`, and `guidance` fields used by `slice_review`.
- `skills/paseo-pipeline/plugin/server/guards.ts:503-509` — `toolReminder` line 507 instructs orchestrators to end their turn after `slice_review` succeeds, without mentioning `wave_dispatch`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:645-646,769-772` — `STOP_SIGNAL_RE` runs across the entire `tailText` (not stripped of fenced code blocks or scoped to the tail), so earlier prose mentions of `BLOCKED` or `INCOMPLETE` suppress auto-continue.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:696,753-756` — `auditMainSessionTurn` exits early with `reason: "no_new_commit"` whenever `!madeNewCommit`, leaving uncommitted dirty edits uncontinued.
- `skills/paseo-pipeline/lib/change-state.mjs:5-11,56-77` — `paseo-change-state.json` supports only the 4 `LEGACY_STATE_FILES` keys (`binding`, `verify`, `verifyIncremental`, `risk`) via dir-lock atomic RMW; there is no unified-only `workflow` key.
- `skills/paseo-pipeline/plugin/server/config.ts:52-62` — `readChangeStateField` reads only keys of `LEGACY_STATE_FILES` from `<gitDir>/paseo-change-state.json`; there are no `readChangeWorkflow`/`writeChangeWorkflow` helpers in the plugin.
- `skills/paseo-pipeline/plugin/server/tools.ts:232-246,917-927` — `change_start` has no `continuous` option; `wave_status({ consumeReviewAgentId })` always returns `nextAction: "ready_for_delivery_confirmation"` on final PASS (`!review.incremental && review.verdict === "PASS"`).
- `skills/paseo-pipeline/plugin/server/scheduler.ts:22-51` — `scheduler.ts` exposes routing and glob helpers (`classifyOrchestrationRoute`, `isConstrainedModuleGlob`) without single-writer overload assessment or Wave-DAG concurrency detection.
- `skills/paseo-pipeline/plugin/server/tools.ts:311-342` — `wave_dispatch` (`LeaseTaskSchema` and top-level input) has no `singleWriterReason` parameter and emits no `wave_plan` telemetry event.
- `skills/paseo-pipeline/lib/scorecard.mjs:348,387-403,419,451-470,508` — `scorecard` aggregates `wave_dispatch` and `tool_guard` events in `d2.waveDispatch` without tracking `wave_plan` concurrency or single-writer overload metrics.
- `skills/paseo-pipeline/openspec-schema-tier2/templates/tasks.md:1-33` and `skills/paseo-pipeline/openspec-schema-tier2/schema.yaml:18-24` — tasks template and instructions describe cohesive vertical Phases without explicit `Wave:` metadata or Wave-DAG planning guidance.
- `skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` — reflect W2-A2 baseline (12,996 LOC) prior to W2-A3 `continuous`, `yield_turn`, `singleWriterReason`, `wave_plan`, `detached: true, subscribe: true`, and D2 concurrency metrics.

## Affected Existing Tests

- `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs` — asserts `isBusyWaitPolling` behavior (`setTimeout(()=>{}, 180000)` blocked, `setTimeout(()=>run(), 180000)` allowed) and `auditMainSessionTurn` auto-continue/stop-signal behavior.
- `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs` — tests `change_start`, `wave_dispatch`, `toolReminder`, and bounded auto-continue.
- `skills/paseo-pipeline/test/golden-path-scheduler.test.mjs` — tests `wave_dispatch` DAG queuing, `chanpin` recon, and `wave_status` metadata.
- `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs` — tests `buildScorecard` / `renderScorecardMarkdown` output and honest `null`/`UNVERIFIED` reporting.
- `skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs` — verifies the 5 Golden Path tools and `change_start` session hygiene warning.
- `skills/paseo-pipeline/test/tool-guard-hook.test.mjs` — tests `tool-guard-hook.mjs` busy-wait and guard rules.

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

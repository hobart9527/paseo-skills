# Baseline Facts

- Generated: 2026-12-25T01:26:07.932Z | Change: `scheduler-closure-fixes` | Branch: `feat/scheduler-closure-fixes` | HEAD: `7fc697017a2b` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `intent-scoped-golden-path` (openspec/specs/intent-scoped-golden-path/spec.md): Ordered outer gate, watermarked incremental review, watchdog self-healing, `Auto-continue` boundaries, separation of powers, review turn handoff.
- `paseo-scheduler-plane` (openspec/specs/paseo-scheduler-plane/spec.md): Capability×quota×heterogeneity router, DAG task queue & backpressure in `wave_dispatch`, warm reviewer reuse & Tier 2-Lite briefs, workspace lifecycle archiving.
- `harness-hardening` (openspec/specs/harness-hardening/spec.md): Golden path hardening, control-plane liveness, telemetry isolation, 1-hop async review, concurrency invariants.

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/watchdog.ts:245-266`: `parseReviewFindingsText` matches only lines starting with `P0`/`P1`/`P2` (`FINDING_LINE_RE`); Markdown section headings such as `## P1 Blockers` followed by `1. **...**` list items yield `[]`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:270-299` & `skills/paseo-pipeline/plugin/server/tools.ts:1010-1017` & `skills/paseo-pipeline/plugin/server/tools.ts:1416`: `consumeReviewAgentId` clears `result: undefined`, making `priorBlockedReview?.result?.report?.slice(0, 2000)` dead on R2 when structured `findings` is empty.
- `skills/paseo-pipeline/brief.mjs:33-65`: `--snapshot` recursively calls `runBrief` on `reviewWorktree` whose `gitDir` lacks the source worktree's `paseo-change-binding.json`, losing Tier 2-Lite `binding.reason` and `strictTdd`.
- `skills/paseo-pipeline/plugin/server/state.ts:94-99`: `reconcileOnBoot()` resets `slices` (`landing -> failed`) and `leases` (`running -> failed`) but leaves `queue` rows stuck in `status === "dispatched"`.
- `skills/paseo-pipeline/plugin/index.server.ts:224-262`: `releaseAgent` cancels a running lease directly via `store.updateLease` without invoking `auditLeaseTurn`, skipping queue row cancellation, repo queue drain, and parent wave-complete wake.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:190-232`: `pickReadyQueuedTasksForRepo` populates `reservedByWt` from `queue` (`dispatched`) and `leases` (`running`), omitting `listImmediateReservations(repoRoot)`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:396-400`: `auditLeaseTurn` excludes `siblingScopes` for any non-canceled lease created within the past 60 minutes rather than only temporally overlapping leases (`other.status === "running" || other.updatedAt >= lease.createdAt`).
- `skills/paseo-pipeline/plugin/server/guards.ts:491-497`: `toolReminder` lacks ADR-0021 routing guidance (`<=3` files inline vs `>=4` files `wave_dispatch` DAG + `chanpin` read-only parallel recon).
- `skills/paseo-pipeline/plugin/server/watchdog.ts:580-660`: `change_turn_audit` telemetry omits `delegated`, and `auditMainSessionTurn` `Auto-continue` does not guide toward `wave_dispatch` when `ready.length >= 2` or `sourceFilesAhead >= 4`.
- `skills/paseo-pipeline/plugin/server/tools.ts:435-470`: `wave_dispatch` restricts `role` to writer roles (`gongbu`, `gaogong`, `jiangzuo`, `ceshi`) without read-only `chanpin`, and rejects trailing `/` and existing bare directories without documenting constrained module globs.
- `skills/paseo-pipeline/plugin/server/tools.ts:1048-1064`, `skills/paseo-pipeline/plugin/server/config.ts:67`, `skills/paseo-pipeline/tier2-verify.mjs:340-342`: `slice_review` requires a full `paseo-tier2-verify.json` matching HEAD even on R2/R3 repair rechecks (`blockedRounds > 0`); explicit `--incremental` with `fallbackToFull` can currently resolve `rFile` to `paseo-tier2-verify.json`.

## Affected Existing Tests

- `skills/paseo-pipeline/test/golden-path-scheduler.test.mjs`: scheduler queue/drain, warm reviewer reuse, Tier 2-Lite briefs, immediate reservation tests.
- `skills/paseo-pipeline/test/brief.test.mjs`: `brief.mjs` snapshot and Tier 2-Lite placeholder checks.
- `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs`: pre-review ordering, `auditMainSessionTurn`, `Auto-continue`, incremental review tests.
- `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs`: `wave_dispatch` leases, guards, diff audit, and `toolReminder` checks.
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs`: plugin lifecycle hooks, boot reconciliation, and close/archive cleanup.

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

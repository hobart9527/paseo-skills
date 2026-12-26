# Tier 2 Tasks

## Design Seams
- **Reused owners:** `skills/paseo-pipeline/lib/bash-guard.mjs` (`isBusyWaitPolling`), `skills/paseo-pipeline/lib/change-state.mjs` (`withDirLock` / `paseo-change-state.json`), `skills/paseo-pipeline/plugin/server/config.ts` (`readChangeStateField`), `skills/paseo-pipeline/plugin/server/scheduler.ts` (`classifyOrchestrationRoute` / `isConstrainedModuleGlob`), `skills/paseo-pipeline/plugin/server/tools.ts` (`change_start`, `wave_dispatch`, `wave_status`), `skills/paseo-pipeline/plugin/server/guards.ts` (`toolReminder`), `skills/paseo-pipeline/plugin/server/watchdog.ts` (`STOP_SIGNAL_RE`, `auditMainSessionTurn`), `skills/paseo-pipeline/lib/scorecard.mjs` (`buildScorecard`, `renderScorecardMarkdown`).
- **Shared interface / seam:**
  - `paseo-change-state.json` unified-only `workflow` field schema: `{ continuous?: boolean, updatedAt?: string }` (no legacy file; concurrent CLI/plugin writes serialize on `<gitDir>/paseo-change-state.json.lock` with atomic tmp+rename).
  - `wave_plan` telemetry event schema:
    - Guided: `{ event: "wave_plan", verdict: "guidance_requested", taskCount: 1, concurrentReady: false, singleWriterOverload: true, crossLayer: boolean, maxScopeCount: number, branch: string, cwd: string }`
    - Scheduled: `{ event: "wave_plan", verdict: "scheduled", taskCount: number, concurrentReady: boolean, singleWriterOverload: boolean, singleWriterReasonProvided: boolean, crossLayer: boolean, maxScopeCount: number, branch: string, cwd: string }`
  - `singleWriterReason` contract: optional `string` (`min(10)` chars) on both `LeaseTaskSchema` and top-level `wave_dispatch` input; required only when a single writer dispatch is overloaded (`fileCount >= 8` or `buckets.length >= 2`, excluding `role === "ceshi"`).
- **Out of scope:** New Golden Path tools, merging to `main`, `git push`, plugin reload, daemon restart, touching `~/.paseo/` or `~/.claude/`.

## 1. Stop Turn-Stalls & Busy-Wait Bypasses

- [x] 1.1 T-01 Harden `isBusyWaitPolling`, add `wave_dispatch` `yield_turn` handoff contract & `toolReminder` update, narrow `STOP_SIGNAL_RE` to response tail, and auto-continue uncommitted real dirty edits
  - Wave: 0 (core runtime invariants)
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Entry: CLI `node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Scenarios: SCEN-W2A3-01, SCEN-W2A3-02, SCEN-W2A3-04, SCEN-HH-05, SCEN-HH-06, SCEN-HH-15, SCEN-W2A1-06, SCEN-ISGP-04

## 2. Continuous Multi-Change Delivery Semantics

- [x] 1.2 T-02 Persist unified-only `workflow` state in `paseo-change-state.json`, accept `continuous` in `change_start`, and return `auto_ship_local_and_continue` on final PASS when `continuous === true`
  - Wave: 1 (parallel with T-03)
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/change-state.mjs, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Entry: CLI `node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Scenarios: SCEN-W2A3-03, SCEN-W2A2-06

## 3. Dependency-Graph Wave Planning & Overload Soft-Guidance

- [x] 1.3 T-03 Add `assessSingleWriterOverload` and `isWaveConcurrentReady` in `scheduler.ts`, enforce `singleWriterReason` soft-guidance & `wave_plan` telemetry in `wave_dispatch`, and update `paseo-tier2` `tasks.md` template and `schema.yaml`
  - Wave: 1 (parallel with T-02)
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/openspec-schema-tier2/templates/tasks.md, skills/paseo-pipeline/openspec-schema-tier2/schema.yaml, skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Entry: CLI `node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Scenarios: SCEN-W2A3-05, SCEN-W2A3-07, SCEN-GPS-02, SCEN-GPS-06, SCEN-W2A1-01, SCEN-W2A1-02

## 4. Honest Scorecard D2 Concurrency Metrics & Docs Alignment

- [x] 1.4 T-04 Aggregate `wave_plan` into `d2.wavePlans` in `scorecard.mjs` and align `SKILL.md`, `plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md`
  - Wave: 2
  - Depends on: T-02, T-03
  - Write scope: skills/paseo-pipeline/lib/scorecard.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/architecture/harness-principles-and-north-star.md, skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Entry: CLI `node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Scenarios: SCEN-W2A3-06, SCEN-W2A3-08, SCEN-HSP-01, SCEN-HSP-02, SCEN-HSP-05, SCEN-W2A1-05

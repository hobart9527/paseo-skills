# Tier 2 Tasks

## Design Seams
- **Reused owners:** `skills/paseo-pipeline/plugin/server/state.ts`, `watchdog.ts`, `scheduler.ts`, `tools.ts`, `guards.ts`, `config.ts`, `index.server.ts`, `skills/paseo-pipeline/brief.mjs`, `skills/paseo-pipeline/tier2-verify.mjs`.
- **Shared interface / seam:** `TrackedReviewRecord.findingsReportSummary`, `runBrief(..., { sourceBinding })`, `readIncrementalVerifyReceipt`, `wave_dispatch` `role: "chanpin"` & constrained module glob validation, `change_turn_audit.delegated`.
- **Out of scope:** No merge to `main`, no `git push`, no edits to `~/.paseo/config.json` / `~/.claude/CLAUDE.md` / `~/.paseo/task-routing.md`, no plugin reload or daemon restart.

## 1. Phase 1 — Review Findings, Snapshot Binding & Queue Recovery

- [x] 1.1 T-01 Fix section-heading `parseReviewFindingsText`, persist `findingsReportSummary` across `consumeReviewAgentId`, and pass source `binding` through `brief.mjs --snapshot`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/brief.mjs, skills/paseo-pipeline/test/golden-path-scheduler.test.mjs, skills/paseo-pipeline/test/brief.test.mjs
  - Entry: `parseReviewFindingsText`, `slice_review`, `wave_status`, `node skills/paseo-pipeline/brief.mjs tier2-review --snapshot`
  - Verify with: node --test skills/paseo-pipeline/test/golden-path-scheduler.test.mjs skills/paseo-pipeline/test/brief.test.mjs
  - Scenarios: SCEN-GPS-05, SCEN-GPS-03

- [x] 1.2 T-02 Fix queue boot recovery, abnormal close/archive drain via `auditLeaseTurn`, immediate reservation overlap guard, and temporal sibling lease window
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/test/golden-path-scheduler.test.mjs
  - Entry: `ControlStateStore.reconcileOnBoot`, `agent.close.after`, `agent.archive.after`, `pickReadyQueuedTasksForRepo`, `auditLeaseTurn`
  - Verify with: node --test skills/paseo-pipeline/test/golden-path-scheduler.test.mjs skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-HH-15, SCEN-HH-05, SCEN-HH-06

## 2. Phase 2 — Delegation Closure & R2/R3 Incremental Recheck Gate

- [x] 2.1 T-03 Update ADR-0021 `toolReminder`/`Auto-continue`, add `change_turn_audit.delegated`, support constrained module globs and parallel read-only `role: "chanpin"` in `wave_dispatch`, and align docs
  - Depends on: T-01, T-02
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, skills/paseo-pipeline/test/golden-path-scheduler.test.mjs, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Entry: `evaluateAgentOpenBefore`, `auditMainSessionTurn`, `wave_dispatch`
  - Verify with: node --test skills/paseo-pipeline/test/golden-path-scheduler.test.mjs skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs
  - Scenarios: SCEN-GPS-06, SCEN-GPS-02

- [x] 2.2 T-04 Enable R2/R3 incremental verify receipt acceleration in `slice_review` (keeping R1 and `tier2-ship` full closure strict) and protect full receipt from explicit `--incremental` overwrite
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/tier2-verify.mjs, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Entry: `slice_review`, `node skills/paseo-pipeline/tier2-verify.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs skills/paseo-pipeline/test/wave-b-context-verify.test.mjs
  - Scenarios: SCEN-ISGP-07, SCEN-ISGP-01, SCEN-ISGP-06

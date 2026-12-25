# Tier 2 Tasks

## Design Seams
- **Reused owners:** `skills/paseo-pipeline/plugin/server/config.ts` (`EPHEMERAL_SCRATCH_RE`, `isEphemeralScratchPath`, `writeAgentGuardFile`, `leaseScopesOverlap`), `skills/paseo-pipeline/plugin/server/tools.ts` (`wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`), `skills/paseo-pipeline/plugin/server/guards.ts` (`checkAdmission`, `toolReminder`), `skills/paseo-pipeline/plugin/server/watchdog.ts` (`auditLeaseTurn`, `parseReviewFindingsText`, `finishReview`, `startWatchdog`), `skills/paseo-pipeline/hooks/tool-guard-hook.mjs` (`findRunningForeignLeasesForWorktree`), `skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs` (`evaluateRangeGate`), `skills/paseo-pipeline/lib/openspec.mjs` (`checkContractStructure`), `skills/paseo-pipeline/lib/scorecard.mjs` (`buildScorecard`, `summarizeUsageRows`, `renderScorecardMarkdown`), `skills/paseo-pipeline/lib/review-record.mjs` (`recordReview`).
- **Shared interface / seam:** Single-source lease scopes live in both `ControlStateStore.leases` and `<gitDir>/paseo-task-guards/<agentId>.json` (extended atomically via `wave_extend_lease`); `emitSizeTelemetry` gates contract sizing telemetry without altering returned `advisories`; `retainForWarmRecheck` keys strictly on `verdict === "BLOCKED" && !hardCapReached` across both CLI and plugin with `PIPELINE_RETAINED_SNAPSHOT_TTL_MS` reaping.
- **Out of scope:** Merging to `main`, `tier2-ship`, `git push`, Paseo plugin reload/daemon restart, external home/repo config edits, D6/D8 features.

## 1. Lease SSOT, `chanpin` on `main`, and Audit Hygiene

- [x] 1.1 T-01 Unblock pure read-only `wave_dispatch(role: "chanpin")` on default branches, reject frozen OpenSpec change overlap upfront, add atomic `wave_extend_lease`, export `isEphemeralScratchPath`, exempt tracked scratch files in `auditLeaseTurn`, and block unleased parent writes during active child leases in `tool-guard-hook.mjs`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Entry: plugin `wave_dispatch` / `wave_extend_lease` & `PreToolUse` `tool-guard-hook.mjs`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Scenarios: SCEN-W2A1-01, SCEN-W2A1-02, SCEN-GPS-02, SCEN-GPS-06

## 2. Delivery Gate, Observability Hints & Telemetry Suppression

- [x] 2.1 T-02 Block raw `git merge` of unarchived OpenSpec changes into `<default>`, wire `proofOfWorkCommand` and `incrementalVerifyHint` into `wave_status`, update `toolReminder` and `SKILL.md`, and gate contract sizing telemetry behind `emitSizeTelemetry`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Entry: git `prepare-commit-msg` hook, plugin `wave_status`, and `pipeline-run.mjs`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Scenarios: SCEN-W2A1-03, SCEN-W2A1-04, SCEN-ISGP-01, SCEN-ISGP-06, SCEN-ISGP-07

## 3. Scorecard Accuracy & Duplicate Admission Telemetry

- [x] 3.1 T-03 Skip duplicate `same_worktree_lease_admitted` telemetry in `guards.ts` for managed `wave_dispatch` agents, and fix `scorecard.mjs` `--repo` filtering, `agentId` cost dedup with `PARTIAL` status, `waveDispatch` enqueue/admission dedup, and branch-deduped delegation rates
  - Depends on: T-02
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/lib/scorecard.mjs, skills/paseo-pipeline/test/scorecard-and-pow.test.mjs, skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs scorecard`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/scorecard-and-pow.test.mjs skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Scenarios: SCEN-W2A1-05, SCEN-W2A1-06, SCEN-HSP-01, SCEN-HSP-02, SCEN-HH-05, SCEN-HH-06, SCEN-HH-15

## 4. Two-Stage Findings Parser & Warm Snapshot Retention

- [x] 4.1 T-04 Extend `parseReviewFindingsText` for Two-Stage Review findings without splitting sub-bullets, retain detached snapshots at R2 `budgetExhausted` until `hardCapReached` with TTL reaping, and log `warmFallbackReason` on warm-reuse fallback
  - Depends on: T-03
  - Write scope: skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/lib/review-record.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Entry: plugin `slice_review` / `watchdog.ts` & `lib/review-record.mjs`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Scenarios: SCEN-W2A1-07, SCEN-W2A1-08, SCEN-W1-01

# Tier 2 Tasks

## Design Seams
- **Reused owners:** `guards.ts` (`classifyCreateIntent`, `checkAdmission`, `evaluateAgentOpenBefore`), `watchdog.ts` (`auditMainSessionTurn`), `hook-core.mjs` (`emitTelemetry`), `scorecard.mjs` (`buildScorecard`, `summarizeUsageRows`, `computeD3Reviews`, `computeD7Loc`, `renderScorecardMarkdown`).
- **Shared interface / seam:** `emitTelemetry` event names (`tier2_ship`, `plan_wave`, `entropy_gc`, `proof_of_work`, `lease_turn_completed`, `lease_diff_violation`, `slice_review`, `review_completed`, `tier2_verify`) connect CLI/plugin emitters (T-01/T-02) to `scorecard.mjs` aggregators and regression tests (T-03).
- **Out of scope:** G1 host-env sync (`~/.claude/`, `~/.codex/`, `~/.gemini/`), G4–G7 refactors, new `.ts` files under `plugin/server/`, `docs/ARCHITECTURE.md`, daemon restarts, merges, or pushes.

## 1. Wave 1 — Parallel Control Plane & Observability

- [x] 1.1 T-01 Fix sub-orchestrator lease exemption, false Auto-continue suppression, delegated attribution, and toolReminder cues
  - Wave: 1
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/server/watchdog.ts
  - Entry: Plugin hooks `agent.create.before`, `agent.open.before`, `agent.turn.after`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs skills/paseo-pipeline/test/golden-path-scheduler.test.mjs skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Scenarios: SCEN-HPS-01, SCEN-HPS-02, SCEN-HPS-03

- [x] 1.2 T-02 Emit minimal CLI telemetry and calibrate Scorecard v2 metrics with backward-compatible JSON keys
  - Wave: 1
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/lib/scorecard.mjs, skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/lib/wave-plan.mjs, skills/paseo-pipeline/lib/entropy-gc.mjs, skills/paseo-pipeline/lib/proof-of-work.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs scorecard --json`
  - Verify with: node --test skills/paseo-pipeline/test/scorecard-and-pow.test.mjs skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs
  - Scenarios: SCEN-HPS-04, SCEN-HPS-05

## 2. Wave 2 — Regression Suite & Docs Alignment

- [x] 2.1 T-03 Add SCEN-HPS-01..06 regression tests, align principles/SKILL/OVERVIEW docs, and verify D7 LOC budget
  - Wave: 2
  - Depends on: T-01, T-02
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/test/harness-parity-scorecard-v2.test.mjs, docs/architecture/harness-principles-and-north-star.md, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md
  - Entry: CLI `bash skills/paseo-pipeline/test/run-all.sh`
  - Verify with: node --test skills/paseo-pipeline/test/harness-parity-scorecard-v2.test.mjs skills/paseo-pipeline/test/scorecard-and-pow.test.mjs skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs
  - Scenarios: SCEN-HPS-01, SCEN-HPS-02, SCEN-HPS-03, SCEN-HPS-04, SCEN-HPS-05, SCEN-HPS-06

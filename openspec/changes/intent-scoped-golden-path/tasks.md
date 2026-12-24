# Tier 2 Tasks

## 1. Phase 1: Review Ledger, Brief Watermark & Separation Guard

- [x] 1.1 T-01 Add incremental review watermark support to `review-record.mjs`, `pipeline-run.mjs`, `brief.mjs`, and soften `merge-ops.mjs` session reset hint
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/review-record.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/brief.mjs, skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs record-review` & `node skills/paseo-pipeline/brief.mjs tier2-review`
  - Verify with: node --test skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs skills/paseo-pipeline/test/brief.test.mjs
  - Scenarios: SCEN-ISGP-02

- [x] 1.2 T-02 Block non-reviewer self-signed `record-review --verdict PASS` in `bash-guard.mjs` and `tool-guard-hook.mjs`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Entry: Hook `node skills/paseo-pipeline/hooks/tool-guard-hook.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs skills/paseo-pipeline/test/tool-guard-hook.test.mjs
  - Scenarios: SCEN-ISGP-05

## 2. Phase 2: Plugin Control Plane (`slice_review` Gate/Watermark & Watchdog Self-Healing) + Docs/ADR

- [x] 2.1 T-03 Enforce verify/tasks pre-review gate & watermarked incremental dispatch in `tools.ts`/`config.ts`/`state.ts`, self-heal missed review completions & harden `Auto-continue` in `watchdog.ts`, and sync ADR-0020 & docs
  - Depends on: T-01, T-02
  - Write scope: skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/ARCHITECTURE.md, docs/adr/README.md, docs/adr/0020-intent-scoped-golden-path-and-watermarked-review.md, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Entry: Plugin `skills/paseo-pipeline/plugin/server/{tools,watchdog}.ts`
  - Verify with: bash skills/paseo-pipeline/test/run-all.sh && npm --prefix skills/paseo-pipeline/plugin run typecheck
  - Scenarios: SCEN-ISGP-01, SCEN-ISGP-02, SCEN-ISGP-03, SCEN-ISGP-04

# Tier 2 Tasks

## 1. Wave 1 — Parallel Core & Plugin Foundations (Disjoint)

- [x] 1.1 T-01 Pre-verify drift sync in merge-ops to eliminate duplicate full Verify on parallel slices
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/test/convergence.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs tier2-ship`
  - Verify with: node --test skills/paseo-pipeline/test/convergence.test.mjs
  - Scenarios: SCEN-HH-01

- [x] 1.2 T-02 Fix explicit-scope 250-file truncation, isolate NODE_TEST_CONTEXT telemetry, and fix CLI provider-prefix cooldown
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/code-context.mjs, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/lib/paseo.mjs, skills/paseo-pipeline/test/wave-b-context-verify.test.mjs, skills/paseo-pipeline/test/rw-scope-and-audit.test.mjs, skills/paseo-pipeline/test/tool-output-hook.test.mjs
  - Entry: Module exports in `lib/code-context.mjs`, `lib/hook-core.mjs`, `lib/paseo.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/wave-b-context-verify.test.mjs skills/paseo-pipeline/test/rw-scope-and-audit.test.mjs skills/paseo-pipeline/test/tool-output-hook.test.mjs
  - Scenarios: SCEN-HH-02, SCEN-HH-03, SCEN-HH-04

- [x] 1.3 T-03 Harden plugin provider-health keys, reconcile stale inTurn writers, classify shangshu as reader, isolate plugin test telemetry, and support tracked review turn-after handling
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Entry: Plugin modules `plugin/server/{config,guards,state,watchdog}.ts`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-HH-03, SCEN-HH-04, SCEN-HH-05, SCEN-HH-07

## 2. Wave 2 — Slice Dispatch Hardening & Bash Read Guard Pruning

- [x] 2.1 T-04 Fix boundNone inheritance, emit single-source nextWave + safe slice cleanup in land-slice, add shift-left SCEN self-check, and prune PreToolUse bash file-read deny & dead role exports
  - Depends on: T-01, T-02
  - Write scope: skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/lib/roles.mjs, skills/paseo-pipeline/test/tool-guard-hook.test.mjs, skills/paseo-pipeline/test/harness-v7-plan-a.test.mjs, skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs, skills/paseo-pipeline/test/pipeline-run.test.mjs
  - Entry: CLI `pipeline-run.mjs dispatch-slice` / `land-slice`, hook `hooks/tool-guard-hook.mjs`, and `lib/roles.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/tool-guard-hook.test.mjs skills/paseo-pipeline/test/harness-v7-plan-a.test.mjs skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs skills/paseo-pipeline/test/pipeline-run.test.mjs
  - Scenarios: SCEN-HH-08, SCEN-HH-09, SCEN-HH-10

## 3. Wave 3 — Plugin 1-Hop Review/Cleanup & Docs/ADR-0017 Sync (Parallel)

- [x] 3.1 T-05 Add 1-hop async slice_review tool, handoff-safe slice_land, failed-dispatch rollback, and MergeTrain auto-cleanup consuming land-slice nextWave
  - Depends on: T-03, T-04
  - Write scope: skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/merge-train.ts, skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Entry: Plugin tools `slice_dispatch`, `slice_land`, `slice_review`, `wave_status` and `MergeTrain`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-HH-06, SCEN-HH-07, SCEN-HH-08

- [x] 3.2 T-06 Align runtime docs, plugin overview, architecture entry, and record ADR-0017
  - Depends on: T-04
  - Write scope: skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, README.md, docs/ARCHITECTURE.md, docs/adr/README.md, docs/adr/0017-golden-path-hardening-async-review-and-pruning.md
  - Entry: Documentation and ADR index
  - Verify with: bash skills/paseo-pipeline/test/run-all.sh
  - Scenarios: SCEN-HH-10

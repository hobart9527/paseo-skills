# Tier 2 Tasks

## Design Seams
- **Reused owners:** `skills/paseo-pipeline/lib/hook-core.mjs` (policy/guard/telemetry SSOT), `skills/paseo-pipeline/lib/review-record.mjs` (ledger & snapshot helpers), `skills/paseo-pipeline/lib/verify-runner.mjs` (command runner & base comparison), `skills/paseo-pipeline/plugin/server/state.ts` (persisted state store).
- **Shared interface / seam:** `plugin/server/scheduler.ts` exposes provider routing (`selectProviderPair`), DAG queue/drain (`enqueueWaveTasks`, `drainQueue`), warm reviewer affinity lookup (`getWarmReviewer`), and workspace archive hygiene (`archiveWorkspaceSafe`). CLI and plugin share `policy.json` fault patterns and `emitTelemetry` temp-dir isolation.
- **Out of scope:** No merge to `main`, no `git push`, no edits to `~/.paseo/config.json` / `~/.claude/CLAUDE.md` / `~/.paseo/task-routing.md`, no live plugin reload or daemon restart.

## 1. Phase 1 — Golden-Path Convergence & Stop-the-Bleeding

- [x] 1.1 T-01 Convergent review loop, structured findings persistence, warm `anchasi` delta recheck, and placeholder-free `Tier 2-Lite` briefs
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/lib/review-record.mjs, skills/paseo-pipeline/brief.mjs, docs/tier2-reviewer-brief.md, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs, skills/paseo-pipeline/test/brief.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/brief.mjs tier2-review` and plugin `slice_review`
  - Verify with: node --test skills/paseo-pipeline/test/brief.test.mjs skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Scenarios: SCEN-HH-07, SCEN-GPS-03, SCEN-ISGP-01

- [x] 1.2 T-02 Layered verification receipt caching for incremental/repair rounds while keeping full `--closure` outer gate
  - Depends on: none
  - Write scope: skills/paseo-pipeline/tier2-verify.mjs, skills/paseo-pipeline/lib/verify-runner.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/wave-b-context-verify.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/tier2-verify.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/wave-b-context-verify.test.mjs
  - Scenarios: SCEN-ISGP-06, SCEN-HH-02

- [x] 1.3 T-03 Strong telemetry isolation (`NODE_TEST_CONTEXT` preserved + tmp/fixture cwd guard), expanded fault patterns, and real observability fields
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/lib/verify-runner.mjs, skills/paseo-pipeline/plugin/server/policy.json, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/lib/paseo.mjs, skills/paseo-pipeline/test/convergence.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs` and plugin `emitTelemetry`
  - Verify with: node --test skills/paseo-pipeline/test/convergence.test.mjs skills/paseo-pipeline/test/tool-output-hook.test.mjs
  - Scenarios: SCEN-HH-03, SCEN-HH-04

## 2. Phase 2 — Native Paseo Scheduler Plane & One-In-One-Out Pruning

- [ ] 2.1 T-04 Native Paseo scheduler (`scheduler.ts`) with capability×quota×heterogeneity routing, DAG queue/backpressure in `wave_dispatch`, warm session affinity, and workspace archive hygiene
  - Depends on: T-01, T-02, T-03
  - Write scope: skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/test/golden-path-scheduler.test.mjs
  - Entry: plugin `wave_dispatch`, `change_start`, `wave_status`, `slice_review`
  - Verify with: node --test skills/paseo-pipeline/test/golden-path-scheduler.test.mjs skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-GPS-01, SCEN-GPS-02, SCEN-GPS-04, SCEN-HH-08

- [ ] 2.2 T-05 One-In-One-Out pruning (collapse duplicate helpers, legacy guard fallback, unused dual-track paths) + ADR-0021 & doc alignment
  - Depends on: T-04
  - Write scope: skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/merge-train.ts, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/adr/README.md, docs/adr/0021-golden-path-scheduler-and-pruning.md
  - Entry: repo LOC check & plugin build/test suite
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && bash skills/paseo-pipeline/test/run-all.sh
  - Scenarios: SCEN-GPS-04, SCEN-HH-03, SCEN-HH-07

# Tier 2 Tasks

## Design Seams
- **Reused owners:** `skills/paseo-pipeline/plugin/server/config.ts` (`runPipelineJson`, `notifyParentQueued`, `readChangeStateField`), `skills/paseo-pipeline/plugin/server/tools.ts` (`change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`), `skills/paseo-pipeline/plugin/server/watchdog.ts` (`auditLeaseTurn`, `handleTurnAfter`, `checkReviewers`, `reapExpiredRetainedSnapshots`), `skills/paseo-pipeline/plugin/server/state.ts` (`ControlStateStore`), `skills/paseo-pipeline/plugin/server/guards.ts` (`classifyCreateIntent`, `recoverSessionIntent`, `evaluateAgentOpenBefore`), `skills/paseo-pipeline/lib/code-context.mjs` (`generateRepoMap`, `loadRepoMap`), `skills/paseo-pipeline/lib/worktree-ops.mjs` (`prepareAuthor`), `skills/paseo-pipeline/pipeline-run.mjs`.
- **New cohesive modules:** `skills/paseo-pipeline/lib/change-state.mjs` (atomic unified `<gitDir>/paseo-change-state.json` reader/writer with transparent legacy individual-file fallback and cleanup of superseded legacy files on write) and `skills/paseo-pipeline/lib/entropy-gc.mjs` (`<= 160` LOC script-first GC CLI). Because `plugin/` packages standalone, `plugin/server/config.ts` reads `paseo-change-state.json` with a matching fallback helper instead of cross-importing `../../lib/*.mjs`.
- **Out of scope:** Merging to `main`, `tier2-ship`, `git push`, Paseo plugin reload/daemon restart, external home/repo config edits.

## 1. Pure Subtraction — Retire Legacy Track

- [x] 1.1 T-01 Delete `lib/slice-dispatch.mjs` and `plugin/server/merge-train.ts` (extracting `runPipelineJson` and `notifyParentQueued` into `plugin/server/config.ts`), prune retired `slice_dispatch`/`slice_land`/`MergeTrain`/`dispatch-slice`/`land-slice` paths and dead exports across plugin server, CLI, guards, hooks, and legacy tests
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/plugin/server/merge-train.ts, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/test/plugin-control-plane.test.mjs, skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs, skills/paseo-pipeline/test/golden-path-scheduler.test.mjs, skills/paseo-pipeline/test/rw-scope-and-audit.test.mjs
  - Entry: plugin `createPipelineTools` / `ControlStateStore` & CLI `pipeline-run.mjs`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs
  - Scenarios: SCEN-W2A2-01, SCEN-GPS-04

## 2. State-Source Convergence, Compaction & Role Fix

- [x] 2.1 T-02 Converge `binding`, `verify`, `verifyIncremental`, and `risk` into `<gitDir>/paseo-change-state.json` via `lib/change-state.mjs` and `plugin/server/config.ts` with atomic writes and legacy fallback; tighten `ControlStateStore` TTLs (`6h`/`24h`), strip legacy `slices`, and clear `findingsReportSummary` on terminal non-retained review consume; fix write-mode `antigravity/gemini-helium` `chanpin` misclassification in `guards.ts` and `index.server.ts`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/change-state.mjs, skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/tier2-verify.mjs, skills/paseo-pipeline/lib/risk-scan.mjs, skills/paseo-pipeline/risk-scan.mjs, skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/lib/proof-of-work.mjs, skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs, skills/paseo-pipeline/hooks/tool-output-hook.mjs, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs
  - Entry: `lib/change-state.mjs`, plugin `classifyCreateIntent`, `ControlStateStore`, `wave_status`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs
  - Scenarios: SCEN-W2A2-02, SCEN-W2A2-03, SCEN-W2A2-04

## 3. Zero-Conflict Repo Map & Session Hygiene Brake

- [x] 3.1 T-03 Write auto-generated repo maps to `<commonGitDir>/paseo-repo-map.md` (with optional `--tracked` flag on `repo-map --write`), load `<commonGitDir>/paseo-repo-map.md` first with fallback to committed `openspec/repo-map.md`/`docs/repo-map.md`, update `brief.mjs` heading, and emit `sessionHygieneWarning` when `change_start` starts a 2nd+ distinct feature branch in one orchestrator session
  - Depends on: T-02
  - Write scope: skills/paseo-pipeline/lib/worktree-ops.mjs, skills/paseo-pipeline/lib/code-context.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/brief.mjs, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/pipeline-run.test.mjs, skills/paseo-pipeline/test/brief.test.mjs, skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs
  - Entry: `prepare-author`, `pipeline-run.mjs repo-map`, `brief.mjs`, plugin `change_start`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs skills/paseo-pipeline/test/brief.test.mjs skills/paseo-pipeline/test/pipeline-run.test.mjs
  - Scenarios: SCEN-W2A2-05, SCEN-W2A2-06

## 4. Entropy GC CLI & Docs Alignment

- [x] 4.1 T-04 Add dry-run-by-default `pipeline-run.mjs entropy-gc [--repo <path>] [--apply] [--ttl-min <n>] [--json]` in `lib/entropy-gc.mjs` (`<= 160` LOC) and align `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`, and `docs/ARCHITECTURE.md`
  - Depends on: T-03
  - Write scope: skills/paseo-pipeline/lib/entropy-gc.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/architecture/harness-principles-and-north-star.md, docs/ARCHITECTURE.md, skills/paseo-pipeline/test/w2-a2-prune-and-converge.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs entropy-gc`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && bash skills/paseo-pipeline/test/run-all.sh
  - Scenarios: SCEN-W2A2-07

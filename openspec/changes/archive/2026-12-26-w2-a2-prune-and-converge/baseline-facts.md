# Baseline Facts: w2-a2-prune-and-converge

- Baseline D7 production LOC (`pipeline-run.mjs scorecard --json`): `14699` across `35` files (base `main` @ `ccf6b79`).
- Target post-W2-A2 D7 production LOC: `<= 13000` (net reduction at least `-1,500` LOC).

## Existing Capabilities
Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them:
- `paseo-scheduler-plane` (`openspec/specs/paseo-scheduler-plane/spec.md`)
- `intent-scoped-golden-path` (`openspec/specs/intent-scoped-golden-path/spec.md`)
- `harness-hardening` (`openspec/specs/harness-hardening/spec.md`)
- `harness-scorecard-and-principles` (`openspec/specs/harness-scorecard-and-principles/spec.md`)
- `sdd-gate-state-closure` (`openspec/specs/sdd-gate-state-closure/spec.md`)

## Verified Code Facts
- `skills/paseo-pipeline/lib/slice-dispatch.mjs:1` implements the retired legacy `slice_dispatch` / `land-slice` track (565 LOC).
- `skills/paseo-pipeline/plugin/server/merge-train.ts:94` defines `class MergeTrain` (213 LOC total) alongside shared utilities `runPipelineJson` at line `66` and `notifyParentQueued` at line `82`.
- `skills/paseo-pipeline/plugin/server/tools.ts:1712` returns `[changeStartTool, waveDispatchTool, waveExtendLeaseTool, sliceReviewTool, waveStatusTool, sliceDispatchTool, sliceLandTool]` (7 tools including retired `slice_dispatch` and `slice_land`).
- `skills/paseo-pipeline/plugin/server/watchdog.ts:1165` defines `checkOrphanSlices` and `handleTurnAfter` at line `896` accepts `mergeTrain: MergeTrain` for legacy slice turn handling.
- `skills/paseo-pipeline/plugin/server/state.ts:57` sets `STALE_DONE_MS = 24 * 60 * 60_000`, persists `slices: Record<string, TrackedSliceRecord>`, and never prunes `continuations` or clears `findingsReportSummary` after consumption.
- `skills/paseo-pipeline/plugin/index.server.ts:104` instantiates `new MergeTrain(store, server.notifications)` and passes it into `createPipelineTools` and `handleTurnAfter`.
- `skills/paseo-pipeline/pipeline-run.mjs:365` and line `378` dispatch the retired `dispatch-slice` and `land-slice` CLI subcommands.
- `skills/paseo-pipeline/plugin/server/guards.ts:185` infers `role` via `roleForProfile(matchedProf)` solely from provider/model pair before checking write mode, allowing write-mode `antigravity/gemini-helium` sessions to be misclassified as `role: "chanpin", access: "reader"`.
- `skills/paseo-pipeline/lib/openspec.mjs:11` defines `BINDING_FILE = 'paseo-change-binding.json'`; `skills/paseo-pipeline/tier2-verify.mjs:342`, `skills/paseo-pipeline/risk-scan.mjs:32`, `skills/paseo-pipeline/lib/merge-ops.mjs:300`, `skills/paseo-pipeline/lib/proof-of-work.mjs:233`, `skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs:93`, `skills/paseo-pipeline/hooks/tool-output-hook.mjs:175`, `skills/paseo-pipeline/lib/hook-core.mjs:330`, `skills/paseo-pipeline/lib/bash-guard.mjs:238`, and `skills/paseo-pipeline/plugin/server/config.ts:69` read/write four separate JSON state files in `<gitDir>`.
- `skills/paseo-pipeline/lib/worktree-ops.mjs:184` writes auto-generated repo maps to tracked `openspec/repo-map.md`; `skills/paseo-pipeline/lib/code-context.mjs:271` loads `openspec/repo-map.md` / `docs/repo-map.md` without checking `<commonGitDir>/paseo-repo-map.md`.
- `skills/paseo-pipeline/pipeline-run.mjs:341` writes `repo-map --write` to tracked `openspec/repo-map.md` by default.
- `skills/paseo-pipeline/plugin/server/tools.ts:392` implements `change_start` without tracking `changesStartedBranches` or emitting `sessionHygieneWarning` on multi-change orchestrator sessions.

## Affected Existing Tests
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs`
- `skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs`
- `skills/paseo-pipeline/test/pipeline-run.test.mjs`
- `skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs`
- `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs`
- `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs`
- `skills/paseo-pipeline/test/golden-path-scheduler.test.mjs`
- `skills/paseo-pipeline/test/w2-a1-p0-fixes.test.mjs`
- `skills/paseo-pipeline/test/brief.test.mjs`
- `skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs`
- `skills/paseo-pipeline/test/harness-v7-plan-a.test.mjs`
- `skills/paseo-pipeline/test/rw-scope-and-audit.test.mjs`

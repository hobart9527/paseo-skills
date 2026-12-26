# Baseline Facts

- Generated: 2026-12-26T04:57:14.809Z | Change: `worktree-workspace-lifecycle` | Branch: `feat/worktree-workspace-lifecycle` | HEAD: `0a866cf8d7de` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `MODIFIED`, `REMOVED`, or `ADDED` deltas instead of duplicating them.

- `paseo-scheduler-plane` (openspec/specs/paseo-scheduler-plane/spec.md): Native Paseo scheduling plane, workspace archiving, and zero-bloat pruning.
- `harness-hardening` (openspec/specs/harness-hardening/spec.md): `tier2-ship --cleanup`, worktree hygiene, and outer-gate enforcement.
- `harness-scorecard-and-principles` (openspec/specs/harness-scorecard-and-principles/spec.md): `entropy-gc`, 8-dimension `scorecard`, D7 LOC budget, and aligned architecture docs.
- `intent-scoped-golden-path` (openspec/specs/intent-scoped-golden-path/spec.md): Direct-Worktree Golden Path docs and execution invariants.

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/tools.ts:258` — `change_start` calls `paseo.workspaces.open(realWt)` directly instead of creating under the primary `projectId`, causing Paseo daemon v0.22.4 to mint a standalone Project per `*-wt-*` worktree.
- `skills/paseo-pipeline/plugin/server/tools.ts:884` — `slice_review` calls `paseo.workspaces.open(reviewWorktree)` directly instead of creating a background workspace under the primary `projectId`, creating orphaned review snapshot projects.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:359` — `archiveWorkspaceSafe(paseo, workspaceId)` already provides non-fatal workspace archiving via `paseo.workspaces.ref(id).archive()`.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:463-474` — `prepareWorkerSession` calls `opts.paseo.workspaces.open(opts.wtRoot)` directly without reusing an existing active workspace for `wtRoot` or attaching to `primaryRoot`'s `projectId`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:1015-1064` — `startWatchdog` runs every 30s calling `checkReviewers`, `checkStaleWriters`, and `reapExpiredRetainedSnapshots`, but has no orphan managed workspace reaper for missing-dir derived pipeline worktrees.
- `@getpaseo/protocol` `WorkspaceCreateRequestSchema` accepts `{ source: { kind: "directory", path, projectId }, title?, background? }`; `projects.list()` returns `{ projects: [{ projectId, projectRootPath }] }`; `workspaces.list()` returns `{ entries: [{ id, workspaceDirectory, projectRootPath, status, archivingAt }] }`.
- Live Paseo v0.22.4 daemon probe empirically verified `paseo workspace create --isolation local --path <tmpDir> --project prj_76dfaaa1fa5dff9a --title "probe-lifecycle" --background --json` keeps project count unchanged (`17 -> 17 -> 17`) and `paseo workspace archive <id>` succeeds cleanly.
- `skills/paseo-pipeline/lib/merge-ops.mjs:414-427` — `runTier2Ship` does not accept `--keep-branch`, and `emitShip` passes `cwd: wtCwd` (the linked worktree basename) instead of the primary repo root, causing `tier2_ship` telemetry rows to record `repo: "*-wt-*"`.
- `skills/paseo-pipeline/lib/merge-ops.mjs:527-552` — `tier2-ship --cleanup` removes matching review snapshots and the merged worktree, but does not safely delete the merged branch (`git branch -d`), run `git worktree prune`, or archive matching Paseo workspaces.
- `skills/paseo-pipeline/lib/entropy-gc.mjs:22-25` — `isTmpReviewSnapshot` matches only `/\/paseo-review-/` and ignores `/\/paseo-baseline-/` detached temp worktrees.
- `skills/paseo-pipeline/lib/entropy-gc.mjs:83-90` — `runEntropyGcData` checks `filterDirtyPorcelain(porcelainRaw(w.path)).realDirtyLines.length > 0` and refuses to clean merged worktrees containing only untracked ephemeral scratch files (`handoff-progress.md`, `.DS_Store`); it also does not best-effort archive removed Paseo workspaces in `--apply` mode.
- `skills/paseo-pipeline/lib/scorecard.mjs:199-210` — `matchesRepoFilter` checks exact `repoFilterBases.has(rowRepo)` and does not fold legacy `${base}-wt-*` / `${base}-fix-*` linked-worktree repo basenames into primary repo `base`.
- Baseline D7 production LOC at `0a866cf` is `13,333` across `36` files.

## Affected Existing Tests

- `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs:296` (`SCEN-HSP-05`) — asserts `docs/ARCHITECTURE.md` retains `2026-12-25` and principles doc retains key terms.
- `skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs:485` (`SCEN-W1-06`) — asserts D5 `已采集`/`AgentUsage`, D6/D8 `[PLANNED]`.
- `skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs:487` (`SCEN-W2A3-08`) — asserts `SKILL.md`, `plugin/OVERVIEW.md`, and principles doc retain W2-A3 markers.
- `skills/paseo-pipeline/test/harness-parity-scorecard-v2.test.mjs:376` (`SCEN-HPS-06`) — asserts valid relative markdown links and v2 markers across docs.

## Project Domain Constitution

context:
  paseo-skills domain constitution (permanent ADRs).
  ADR-0015 zero-bloat pruning discipline: one schema (paseo-tier2), two hard hooks, lean telemetry, zero-friction Tier 2-Lite.
  ADR-0019 direct-worktree golden path (amends ADR-0018): 1 Change = 1 feat/* worktree by default, enabling inner loop, strict feat->main outer gate.
rules:
  specs:
    - Inspect existing capabilities in openspec/specs/ first; reuse them with MODIFIED/REMOVED/ADDED deltas, never duplicate names.
    - Record explicit retirement/negative invariants so acceptance tests assert removals too.
  tasks:
    - Keep one schema and two hard hooks; prefer cohesive vertical tasks on one feat/* worktree over artificial micro-slicing.
    - Keep total skills/paseo-pipeline production LOC <= 13,333 (net LOC <= 0).

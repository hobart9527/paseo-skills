# Worktree & Workspace Lifecycle Hardening (`worktree-workspace-lifecycle`)

## Why

Linked worktrees created by `change_start`, `slice_review`, and `prepareWorkerSession` currently call `paseo.workspaces.open(wtRoot)` directly, which on Paseo v0.22.4 mints a new standalone Project entry for every `*-wt-*` and `paseo-review-*` directory. On exit, `tier2-ship --cleanup` leaves merged local branches, stale worktree metadata, and unarchived Paseo workspaces behind, and emits `tier2_ship` telemetry under `*-wt-*` basenames. `entropy-gc` misses `paseo-baseline-*` snapshots and skips clean-merged worktrees that retain only untracked ephemeral scratch files (`handoff-progress.md` / `.DS_Store`).

A live Paseo v0.22.4 probe confirmed `paseo workspace create --isolation local --path <dir> --project <projectId> --background --json` attaches the directory workspace under the existing primary Project without increasing project count (`17 -> 17 -> 17`), and `paseo workspace archive <id>` archives it cleanly.

## What Changes

1. **Plugin control plane (`scheduler.ts`, `tools.ts`, `watchdog.ts`) — no new `.ts` files:**
   - Export `openOrCreateWorktreeWorkspace(paseo, { wtRoot, primaryRoot, title?, background? })`, reusing existing non-archived workspaces, creating under primary `projectId` (retrying without `background` if unsupported), and falling back cleanly to `paseo.workspaces.open(wtRoot)`.
   - Wire into `tools.ts#change_start` (`title: branch`, `background: false`), `tools.ts#slice_review` (`title: "review:" + branchName`, `background: true`), and `scheduler.ts#prepareWorkerSession`.
   - Export `reapOrphanManagedWorkspaces(store, paseo)` and invoke it in `startWatchdog`'s 30s loop to archive only missing-dir derived pipeline workspaces (`-wt-*`, `paseo-review-*`, `paseo-baseline-*`) with no active agent, running review, or live `running` status.
2. **CLI exit lifecycle & telemetry (`lib/merge-ops.mjs`, `lib/entropy-gc.mjs`, `lib/scorecard.mjs`):**
   - `tier2-ship`: add `--keep-branch`, emit `tier2_ship` telemetry with primary `originRoot` `cwd` (never `*-wt-*`), safely delete merged branch with `git branch -d` (never `-D`), run `git worktree prune`, and best-effort archive matching Paseo workspaces (`PIPELINE_SKIP_PASEO_ARCHIVE=1` skips, non-fatal, 5s timeout).
   - `entropy-gc`: detect both `/paseo-review-` and `/paseo-baseline-`, unlink only verified ephemeral scratch files on clean-merged worktrees in `--apply` mode before `git worktree remove` (never `--force`, never real-dirty/unmerged), and best-effort archive removed Paseo workspaces.
   - `scorecard`: fold legacy `${base}-wt-*` and `${base}-fix-*` repo basenames into primary repo `base` inside `matchesRepoFilter` without matching unrelated prefixes.
3. **Tests & Docs (`test/worktree-workspace-lifecycle.test.mjs`, `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`):**
   - Add `SCEN-WWL-01..06` tests using isolated telemetry files and a fake `paseo` CLI stub.
   - Keep `docs/ARCHITECTURE.md` untouched and D7 production LOC `<= 13,333` (net `<= 0`).

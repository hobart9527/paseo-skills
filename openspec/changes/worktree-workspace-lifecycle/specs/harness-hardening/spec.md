## ADDED Requirements

### Requirement: Complete `tier2-ship --cleanup` Exit Lifecycle & Primary Telemetry Repo
`tier2-ship` SHALL attribute `tier2_ship` telemetry to the primary repository root (never a linked `*-wt-*` worktree basename), and when `--cleanup` removes a merged worktree it SHALL safely delete the merged branch (`git branch -d`), prune worktree metadata, and best-effort archive matching Paseo workspaces.

#### Scenario: SCEN-WWL-03 Ship cleanup deletes merged branch, prunes, archives, and attributes primary repo
- **WHEN** `tier2-ship --cleanup` ships a merged feature branch from a linked worktree
- **THEN** `tier2_ship` telemetry records `cwd` as the primary repo root so `repo` is the primary repo name rather than `*-wt-*`
- **AND** after `git worktree remove` succeeds, it re-verifies ancestry and deletes the merged branch via safe `git branch -d` (NEVER `-D`), unless `--keep-branch` is specified or the branch is the base/default branch
- **AND** it runs `git worktree prune` when any worktree or snapshot was removed, and best-effort archives matching Paseo workspaces for removed worktree/snapshot paths without failing `tier2-ship` when `paseo` is unavailable or `PIPELINE_SKIP_PASEO_ARCHIVE=1`.

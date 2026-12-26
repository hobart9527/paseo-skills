## ADDED Requirements

### Requirement: Baseline Snapshot & Ephemeral Scratch Cleanup in `entropy-gc`
`entropy-gc` SHALL recognize both `/paseo-review-` and `/paseo-baseline-` detached temp snapshots, safely remove verified untracked ephemeral scratch files on clean-merged worktrees in `--apply` mode prior to `git worktree remove`, and best-effort archive removed Paseo workspaces.

#### Scenario: SCEN-WWL-04 Entropy GC baseline snapshots, scratch cleanup, and safe refusal
- **WHEN** `entropy-gc` runs against a repository with detached temp snapshots and linked worktrees
- **THEN** both `/paseo-review-` and `/paseo-baseline-` temp snapshots are detected as snapshot candidates
- **AND** merged linked worktrees whose `filterDirtyPorcelain` reports zero `realDirtyLines` (only verified ephemeral scratch files such as `handoff-progress.md` / `.DS_Store`) have only those scratch files unlinked in `--apply` mode before `git worktree remove` (never `--force`) and recorded in `cleanedScratchFiles`
- **AND** real-dirty or unmerged worktrees are never modified or removed, and removed paths trigger best-effort Paseo workspace archiving respecting `PIPELINE_SKIP_PASEO_ARCHIVE=1`.

### Requirement: Legacy Linked-Worktree Repo Folding in Scorecard
`scorecard`'s `matchesRepoFilter` SHALL fold historical linked-worktree repo basenames (`<repo>-wt-*` and `<repo>-fix-*`) under primary repository `<repo>` without matching unrelated prefixes.

#### Scenario: SCEN-WWL-05 Scorecard legacy worktree repo filter folding
- **WHEN** `scorecard` filters telemetry rows for repository `<repo>`
- **THEN** rows with `repo` equal to `<repo>-wt-<slug>` or `<repo>-fix-<slug>` match `<repo>`
- **AND** unrelated repository names sharing a prefix (e.g. `<repo>-other`, `<repo>2`, `other-<repo>-wt-x`) MUST be excluded.

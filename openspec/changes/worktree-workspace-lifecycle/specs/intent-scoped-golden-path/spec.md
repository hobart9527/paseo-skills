## ADDED Requirements

### Requirement: Worktree & Workspace Lifecycle Documentation Alignment
`SKILL.md`, `plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` SHALL document zero-zombie project-attached workspaces, watchdog orphan reaping, `tier2-ship --cleanup` branch/archive lifecycle, and `entropy-gc` baseline/scratch cleanup while preserving all existing assertions and relative links.

#### Scenario: SCEN-WWL-06 Aligned lifecycle docs and preserved invariants
- **WHEN** documentation alignment checks inspect `skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`, and `docs/ARCHITECTURE.md`
- **THEN** all relative markdown links resolve to existing files, lifecycle updates (`openOrCreateWorktreeWorkspace`, `reapOrphanManagedWorkspaces`, `--keep-branch`, `paseo-baseline-`) are documented accurately, and `docs/ARCHITECTURE.md` remains untouched (`2026-12-25`)
- **AND** total `skills/paseo-pipeline/` production LOC remains `<= 13,333` with no new `.ts` files under `skills/paseo-pipeline/plugin/server/`.

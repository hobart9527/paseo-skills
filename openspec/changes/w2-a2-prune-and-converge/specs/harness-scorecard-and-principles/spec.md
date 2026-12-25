## ADDED Requirements

### Requirement: Script-First Entropy GC CLI
The repository SHALL expose dry-run-by-default `pipeline-run.mjs entropy-gc [--repo <path>] [--apply] [--ttl-min <n>] [--json]` in `lib/entropy-gc.mjs` (`<= 160` LOC) that reports and (only with `--apply`) removes clean merged linked worktrees and expired detached `/tmp/paseo-review-*` snapshots without deleting branches, dirty/unmerged worktrees, or `openspec/changes/`.

#### Scenario: SCEN-W2A2-07 Entropy GC dry-run advisory and safe apply
- **WHEN** `pipeline-run.mjs entropy-gc` runs against a repo containing a clean merged linked worktree, a dirty or unmerged linked worktree, an expired detached review snapshot, and an unarchived `openspec/changes/*` directory
- **THEN** dry-run reports all candidates without mutating, and `--apply` removes only the clean merged linked worktree and expired review snapshot while sparing the dirty/unmerged worktree, branches, and `openspec/changes/*`.

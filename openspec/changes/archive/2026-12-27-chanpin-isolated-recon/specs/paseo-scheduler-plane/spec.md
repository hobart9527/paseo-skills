## ADDED Requirements

### Requirement: Isolated Detached Snapshot Recon for Clean Worktrees
When `wave_dispatch({ role: "chanpin" })` runs on a clean worktree, it SHALL isolate the batch inside one shared detached `paseo-recon-*` snapshot with a `readOnly: true` guard and background workspace, launch readers with `resolveIsolatedReconMode`, block non-readers from `recon:` snapshots, and clean up idempotently while keeping `policy.json#readOnlyModeByProvider` unchanged.

#### Scenario: SCEN-CIR-01 Clean-worktree detached recon snapshot isolation and idempotent cleanup
- **WHEN** `wave_dispatch({ role: "chanpin" })` dispatches a batch on a clean worktree
- **THEN** it creates one shared detached `paseo-recon-*` snapshot at `HEAD` with `<snapGitDir>/paseo-task-guard.json` (`readOnly: true`, `taskId: "recon:<batchId>"`, `role: "chanpin"`) and one shared background workspace `[Recon] <branch>`, launches readers with `resolveIsolatedReconMode` (`antigravity`/`codex` -> `full-access`, `claude` -> `bypassPermissions`, else `resolveReadOnlyModeForProvider`), rejects non-readers entering a `recon:` snapshot with `worktree_concurrency_conflict`, and on last reader settlement (concurrent-safe via `cleaningReaderBatches`) audits snapshot cleanliness (emitting `reader_dirty_violation` if mutated), archives the workspace, and removes the snapshot directory (or cleans up immediately if 0 readers succeed)
- **AND** `skills/paseo-pipeline/plugin/server/policy.json` keeps `readOnlyModeByProvider` as `{ antigravity: "plan", claude: "plan", codex: "auto" }` (`INV-01`/`INV-10`)

### Requirement: Dirty-Worktree Recon Fallback with Post-Turn Zero-Dirty Audit
When the source worktree has real dirty edits (or snapshot creation fails), `wave_dispatch({ role: "chanpin" })` SHALL run readers in `wt.wtRoot` with `resolveReadOnlyModeForProvider`, capture a shared dirty baseline, audit mutations on turn end/close/archive via a helper shared with `auditLeaseTurn`, and instruct readers to prefer native read/search tools.

#### Scenario: SCEN-CIR-02 Dirty-worktree shared fallback and post-turn zero-dirty audit
- **WHEN** `wave_dispatch({ role: "chanpin" })` runs on a worktree with real dirty edits (or snapshot creation fails, e.g. unborn HEAD)
- **THEN** it launches readers in `wt.wtRoot` with `resolveReadOnlyModeForProvider` (`plan`/`auto`), stores one shared `captureDirtyBaseline(wt.wtRoot)` on tracked reader records, includes native read/search preference guidance in `dispatchReadOnlyWorker`'s prompt, and runs `auditReaderTurn` (sharing `collectChangedFilesAgainstBaseline` with `auditLeaseTurn`) on turn end / close / archive to emit `reader_dirty_violation` telemetry and notify the parent when any non-scratch file outside active sibling leases changes
- **AND** direct `dispatchReadOnlyWorker` calls without snapshot args continue to coerce `antigravity` to `plan`

### Requirement: Orphan Recon Snapshot & Workspace Reclamation
The watchdog orphan workspace reaper (`reapOrphanManagedWorkspaces`) and `entropy-gc` SHALL recognize `paseo-recon-*` temporary snapshots and workspaces identically to `paseo-review-*` and `paseo-baseline-*`, reclaiming orphaned entries while sparing active `inTurn` recon batches.

#### Scenario: SCEN-CIR-03 Orphan paseo-recon-* snapshots and workspaces reclaimed safely
- **WHEN** `entropy-gc` or `reapOrphanManagedWorkspaces` encounters a `paseo-recon-*` snapshot worktree or workspace
- **THEN** orphaned/expired entries are reclaimed safely (removed/archived) while snapshots and workspaces referenced by active `inTurn` `chanpin` readers are skipped
- **AND** `paseo-review-*` and `paseo-baseline-*` handling remains intact

## ADDED Requirements

### Requirement: Zero-Zombie Worktree Workspace Attachment
The system SHALL attach managed worktree and review snapshot directories to the primary repository's existing Paseo `projectId` via `openOrCreateWorktreeWorkspace` instead of minting standalone projects via raw `workspaces.open`, reusing active workspaces and falling back safely when `create` or `background` is unsupported.

#### Scenario: SCEN-WWL-01 Worktree workspace reuse, project attachment, and fallback
- **WHEN** `openOrCreateWorktreeWorkspace(paseo, { wtRoot, primaryRoot, title, background })` is invoked for `change_start`, `slice_review`, or `prepareWorkerSession`
- **THEN** an existing non-archived workspace matching `wtRoot` is returned directly via `paseo.workspaces.ref(id)` without calling `create` or `open`
- **AND** when none exists and `primaryRoot` matches a project's `projectRootPath` in `paseo.projects.list()`, `paseo.workspaces.create({ source: { kind: "directory", path: wtRoot, projectId }, ... })` is called (including `background: true` for review snapshots)
- **AND** if `create` throws on `background`, it retries once without `background`, and if `create` is unavailable or still fails, it falls back cleanly to `paseo.workspaces.open(wtRoot)` so mocks exposing only `workspaces.open` keep working.

### Requirement: Watchdog Orphan Managed Workspace Reaper
The watchdog SHALL archive only non-archived, missing-directory workspaces matching derived pipeline path patterns that are not referenced by active agents, running reviews, or live `running` status.

#### Scenario: SCEN-WWL-02 Safe orphan workspace reaping in watchdog loop
- **WHEN** `reapOrphanManagedWorkspaces(store, paseo)` executes inside `startWatchdog`
- **THEN** it archives only non-archived entries whose directory matches `/-wt-[A-Za-z0-9._-]+$/` or `/\/paseo-(?:review|baseline)-[^/]+$/`, no longer exists on disk, has no active `inTurn` agent or running review reference in `store`, and does not report `status === "running"`
- **AND** it emits `{ event: "watchdog", action: "orphan_workspace_reaped", workspaceId, cwd }` for each archived workspace
- **AND** it MUST never archive primary checkouts, unrelated directories, existing directories, active/referenced workspaces, or `running` workspaces, and returns `0` when `paseo.workspaces.list` is unavailable.

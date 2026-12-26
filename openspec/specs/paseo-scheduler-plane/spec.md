# paseo-scheduler-plane Specification

## Purpose

Introduce a native Paseo agent scheduling plane inside `paseo-pipeline-control` that routes work by capability × quota × heterogeneity, manages DAG task queues with concurrency backpressure, reuses warm sessions safely, aligns workspace lifecycle archiving, and drives One-In-One-Out pruning of redundant dual-track code.

## Requirements

### Requirement: Capability, Quota & Heterogeneity Router
The scheduler SHALL route implementer and reviewer dispatches across healthy providers using `paseo.providers.listUsage()` and `paseo.providers.diagnostic()` when available (degrading gracefully when absent or failing), skipping cooling-down or quota-exhausted providers and enforcing `reviewer.family !== implementer.family`.

#### Scenario: SCEN-GPS-01 Quota-aware heterogeneous routing with graceful SDK fallback
- **WHEN** the scheduler selects a reviewer or worker and usage/diagnostic data reports the primary provider is unavailable or nearly exhausted (OR when `listUsage`/`diagnostic` throws or is absent)
- **THEN** unhealthy/exhausted providers are skipped in favor of a healthy fallback enforcing `reviewer.family !== implementer.family`; when SDK telemetry is unavailable, routing falls back cleanly to profile + cooldown health without crashing

### Requirement: DAG Task Queue & Backpressure in `wave_dispatch`
`wave_dispatch` SHALL support DAG writer tasks with backpressure queuing, allow pure read-only `role: "chanpin"` dispatches on default branches (keeping writers blocked), reject frozen OpenSpec change overlap upfront (`FROZEN_CONTRACT_IN_SCOPE`), allow constrained module globs while rejecting bare dirs/broad globs, and provide atomic `wave_extend_lease`. `toolReminder`, `Auto-continue`, and `change_turn_audit.delegated` SHALL reflect ADR-0021 routing.

#### Scenario: SCEN-GPS-02 Backpressure queuing and dependency draining
- **WHEN** `wave_dispatch` receives tasks exceeding `maxConcurrentWriters` or tasks declaring `dependsOn` prerequisites
- **THEN** tasks beyond the writer cap or with unsatisfied dependencies enter `queued` state with `queueWaitMs` tracking rather than returning a hard `concurrency-cap` error; as active leases complete, the scheduler automatically dispatches the next ready tasks and emits a single wave-complete wakeup once all queued and active tasks finish

#### Scenario: SCEN-GPS-06 Constrained globs, parallel read-only chanpin dispatch, and ADR-0021 delegation cues
- **WHEN** `wave_dispatch` receives a constrained module glob (e.g. `src/components/modal/*`), an overly broad glob (e.g. `**` or `src/**`), or a batch of `role: "chanpin"` tasks without `scope`; OR `auditMainSessionTurn` audits a turn on a feature branch
- **THEN** constrained module globs are admitted while overly broad globs and bare directories remain rejected; `chanpin` tasks run concurrently with `access: "reader"` without consuming writer slots, registering leases, or writing write-guard files, and wake the parent once the batch finishes; `change_turn_audit` emits `delegated` and `Auto-continue` / `toolReminder` guide `>=2` ready tasks or `>=4` source files toward `wave_dispatch`
- **AND** `chanpin` tasks MUST NEVER trigger `auditLeaseTurn` write-escape audits or acquire writer privileges

#### Scenario: SCEN-W2A1-01 Read-only chanpin on main and frozen contract scope rejection
- **WHEN** `wave_dispatch` is called on a default branch (`main`/`master`) with pure `role: "chanpin"` tasks, OR with a writer task on `main`, OR with a writer task on a feature branch whose `scope` overlaps the frozen `openspec/changes/<change>` directory
- **THEN** pure `chanpin` tasks succeed without requiring a feature branch; writer tasks on default/detached branches are rejected; and writer scopes overlapping the bound frozen OpenSpec change directory are rejected upfront with `reasonCode: "FROZEN_CONTRACT_IN_SCOPE"`

#### Scenario: SCEN-W2A1-02 Atomic wave_extend_lease and zero false-positive lease audits
- **WHEN** `wave_extend_lease` extends a running owned lease with valid disjoint paths (or invalid/overlapping paths), OR `auditLeaseTurn` audits a worktree containing tracked ephemeral scratch files (`handoff-progress.md` / `.DS_Store`), OR `tool-guard-hook.mjs` intercepts a parent `Write`/`Edit` while a foreign child lease is running
- **THEN** valid extensions atomically update both `store.updateLease` and `paseo-task-guards/<agentId>.json` (plus tracked `writeScope`) so `auditLeaseTurn` records `completed` without false violations; invalid/overlapping paths are rejected; tracked and untracked ephemeral scratch files are skipped before classifying `escapedFiles`; and unleased parent writes to non-scratch files during an active child lease are denied with `reasonCode: "active_child_lease_parent_write"` while leased child writes remain permitted

### Requirement: Warm Reviewer Reuse & Tier 2-Lite Placeholder-Free Briefs
The review plane SHALL persist structured `BLOCKED` findings from inline lines and severity headings (e.g. `## P1 Blockers`), persist `findingsReportSummary` independently of `result`, warm-reuse healthy `anchasi` sessions on R2/R3 with delta diffs, populate `Tier 2-Lite` briefs without `<R1..R5>` placeholders, and forward the source worktree's `paseo-change-binding.json` through `brief.mjs --snapshot`.

#### Scenario: SCEN-GPS-03 Warm delta recheck and placeholder-free Tier 2-Lite briefs
- **WHEN** a branch receives a `BLOCKED` review at `R1` and re-invokes `slice_review` at `R2`, OR runs `brief.mjs tier2-review` on a `Tier 2-Lite` (`mode: "none"`) branch
- **THEN** `R2` sends only `priorFindings` plus `prevSha..HEAD` diff to the reused `anchasi` agent (or cold-start replacement with identical delta constraints) with `reviewerReused` and `reviewRound` recorded, and `Tier 2-Lite` briefs contain zero unfilled `<R1..R5>`/`<evidence per R;...>`/`<files / functions>` placeholder tokens

#### Scenario: SCEN-GPS-05 Section-heading findings, persistent summary fallback, and snapshot binding passthrough
- **WHEN** a `BLOCKED` reviewer report lists findings under `## P1 Blockers` without repeating `P1` on each list line, `consumeReviewAgentId` clears `result`, and R2 runs `slice_review`; OR `brief.mjs tier2-review --snapshot` compiles a brief for a `Tier 2-Lite` worktree
- **THEN** `parseReviewFindingsText` extracts each item with inherited severity `P1` (resetting on unrelated headings like `## Baseline` or switching on `## P2 Advisories`), `findingsReportSummary` stays populated after `consumeReviewAgentId` and feeds R2 `priorFindingsText` when structured findings are absent, and `brief.mjs --snapshot` preserves the source worktree's `binding.reason` and `strictTdd`
- **AND** fenced code blocks and unrelated heading bullets MUST NOT be misparsed as P0/P1 blockers

### Requirement: Workspace Lifecycle Archiving & Zero-Bloat Pruning
Releasing a review snapshot or temporary worker workspace SHALL archive its Paseo workspace. `createPipelineTools` SHALL expose only the 5 Golden Path tools, strip legacy `slices` on save, prune completed records after `6h` (`24h` continuations), and clear `findingsReportSummary` on consumed terminal non-retained reviews. Production LOC in `skills/paseo-pipeline/` MUST drop at least `-1,500` from the `14,699` baseline (`<= 13,000` target).

#### Scenario: SCEN-GPS-04 Snapshot release archives workspace and routing metadata stays explicit
- **WHEN** a review snapshot finishes or fails during dispatch, OR `change_start` / `wave_status` reports orchestration state
- **THEN** `releaseSnapshotWorktree` invokes workspace archive cleanup alongside `git worktree remove` (tolerating archive errors without blocking release), and `change_start`/`wave_status` expose routing mode (`<=3` files fast-path vs delegated wave), queue depth, active leases, and reviewer reuse metadata; prod LOC strictly decreases below the 13,004 baseline

#### Scenario: SCEN-W2A2-01 Only 5 Golden Path tools exposed and legacy slices stripped
- **WHEN** `createPipelineTools(store)` is called and a `pipeline-control-state.json` containing a legacy `slices` map is loaded and saved
- **THEN** only `change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, and `wave_status` are returned with zero `slice_dispatch`/`slice_land`/`MergeTrain`, and the saved state omits `slices`.

#### Scenario: SCEN-W2A2-03 Control-state compaction and summary clearing
- **WHEN** `ControlStateStore.prune()` runs with completed reviews/leases/queue older than `6h` and continuations older than `24h`, and `wave_status({ consumeReviewAgentId })` consumes a terminal non-retained review
- **THEN** stale records are pruned and `findingsReportSummary` is cleared on the consumed review record.

### Requirement: Wave Handoff Yield Contract and Single-Writer Overload Soft-Guidance
`wave_dispatch` SHALL return the non-polling `yield_turn` handoff contract whenever at least one task is dispatched or queued (writer or `chanpin`), `toolReminder` SHALL cover both `slice_review` and `wave_dispatch`, and single-writer dispatches across `>= 8` files or `>= 2` top-level packages/layers (excluding `role: "ceshi"`) SHALL require `singleWriterReason` (`>= 10` chars) and emit `wave_plan` telemetry.

#### Scenario: SCEN-W2A3-02 wave_dispatch returns non-polling yield_turn handoff contract and toolReminder covers both tools
- **WHEN** `wave_dispatch` dispatches or queues at least one task (single-task writer, single-task `chanpin` recon, or batch `tasks: [...]`) (`skills/paseo-pipeline/plugin/server/tools.ts:478`)
- **THEN** both `text` and `structuredContent` include the non-polling async handoff contract (`nextAction: "yield_turn"`, `resume: "automatic"`, `requiresUserInput: false`, and `guidance` instructing the orchestrator to end its turn without sleeping or polling)
- **AND** `guards.ts` `toolReminder` (`skills/paseo-pipeline/plugin/server/guards.ts:507`) names both `slice_review` and `wave_dispatch` as automatic handoff points

#### Scenario: SCEN-W2A3-05 Single-writer overload soft-guidance and wave_plan concurrency telemetry
- **WHEN** `wave_dispatch` receives a single non-`ceshi` writer task touching `>= 8` files or `>= 2` distinct top-level package/layer buckets (e.g. `packages/server` and `packages/web`, while `packages/server/src` + `packages/server/test` share one bucket) without `singleWriterReason` (`>= 10` chars), OR with a valid `singleWriterReason`, OR with a multi-task Wave DAG (`tasks: [...]`) (`skills/paseo-pipeline/plugin/server/tools.ts:324`)
- **THEN** an unreasoned overloaded single-writer dispatch returns `isError: true` with `reasonCode: "SINGLE_WRITER_OVERLOAD_GUIDANCE"`, `fileCount`, `buckets`, and `reasons`, and emits `wave_plan` telemetry with `verdict: "guidance_requested"`
- **AND** valid single-writer dispatches (including `role: "ceshi"`, single-bucket `< 8` files, or provided `singleWriterReason`) and multi-task batches proceed and emit one `wave_plan` telemetry event with `verdict: "scheduled"`, `taskCount`, `concurrentReady`, `singleWriterOverload`, `crossLayer`, and `maxScopeCount`

### Requirement: Provider-Aware Read-Only Mode SSOT & Batch `wave_dispatch` Total-Failure Fail-Closed
The scheduler and guard layers SHALL resolve read-only agent `modeId` from `policy.json#readOnlyModeByProvider` (`antigravity: "plan"`, `claude: "plan"`, `codex: "auto"`), mirrored identically in `config.ts` and `lib/hook-core.mjs`, never returning invalid `"read-only"` for known providers. When a batch `wave_dispatch` fails every task with zero dispatched and zero queued items, it SHALL return `isError: true`, `structuredContent.ok === false`, and `stage: "batch-dispatch-failed"`.

#### Scenario: SCEN-W2A4-01 Provider-aware read-only mode SSOT across scheduler and failovers
- **WHEN** `resolveReadOnlyModeForProvider`, `dispatchReadOnlyWorker`, `evaluateAgentCreateBefore`, or `tool-guard-hook.mjs#applyProviderCircuitBreaker` selects a read-only mode for `antigravity`, `claude`, `codex`, or an unknown custom provider (`skills/paseo-pipeline/plugin/server/policy.json:1`, `skills/paseo-pipeline/plugin/server/scheduler.ts:397`, `skills/paseo-pipeline/plugin/server/guards.ts:381`, `skills/paseo-pipeline/hooks/tool-guard-hook.mjs:199`)
- **THEN** `antigravity` resolves to `"plan"`, `claude` resolves to `"plan"`, `codex` resolves to `"auto"` (even if the profile or original mode was `"full-access"` or `"read-only"`), and every mapped value in `policy.json#readOnlyModeByProvider` exists in the verified Paseo provider mode catalog without ever producing `"read-only"` for those 3 providers
- **AND** unknown custom providers preserve `preferredMode` if it is `"plan"` or `"read-only"`, otherwise defaulting to `"plan"`

#### Scenario: SCEN-W2A4-02 Batch `wave_dispatch` total failure returns fail-closed error
- **WHEN** `wave_dispatch` runs in batch mode (`tasks: [...]`) and every task fails so `dispatched.length === 0` and zero tasks remain `status: "queued"` (`skills/paseo-pipeline/plugin/server/tools.ts:522`)
- **THEN** it returns `isError: true` with `structuredContent.ok === false`, `stage: "batch-dispatch-failed"`, `failedCount`, and `dispatched`/`queued` details instead of `ok: true` or `dispatchMode: "queued_dag"`

### Requirement: Static Wave DAG Validation and Atomic Wave 0 Parallel Dispatch
`wave_dispatch` SHALL validate batch task graphs upfront (failing closed on `DAG_DUPLICATE_SLUG`, `DAG_DANGLING_DEPENDENCY`, and `DAG_CYCLE_DETECTED`), synchronously reserve all immediately runnable Wave 0 leases before any `await`, share one `captureDirtyBaseline`, and launch Wave 0 workers via `Promise.all` (releasing reservations in `finally`).

#### Scenario: SCEN-DAG-01 Static DAG validation and atomic Wave 0 parallel launch
- **WHEN** `wave_dispatch` receives a batch with duplicate slugs, a dangling dependency, or a cycle, OR receives a valid Diamond DAG with mutually disjoint Wave 0 writer tasks
- **THEN** invalid graphs fail closed (`isError: true`, `stage: "validate-dag"`, matching `reasonCode`) without dispatching or queuing any task; valid Wave 0 tasks share one baseline snapshot, reserve leases synchronously before async calls, and launch concurrently via `Promise.all`
- **AND** if an immediate Wave 0 worker fails creation, its transitive queued dependents are cascade-blocked rather than left dangling in `queued` state

### Requirement: Critical-Path First and Worktree Fair-Share Queue Drain
`pickReadyQueuedTasksForRepo` SHALL compute `criticalPathDepth` and `downstreamCount` over queued tasks per worktree and drain ready tasks ordered by: idle worktrees first (`0` active leases), `criticalPathDepth` desc, `downstreamCount` desc, `scopes.length` desc, and `enqueuedAt` asc. Dead `pickReadyQueuedTasks` SHALL be removed.

#### Scenario: SCEN-DAG-02 Critical-path first and worktree fair-share queue drain
- **WHEN** multiple queued tasks across one or more worktrees compete for limited `availableSlots`
- **THEN** idle worktrees (`0` active leases) receive fair-share slots ahead of already-active worktrees, ties favor higher `criticalPathDepth`, then higher `downstreamCount`, then larger `scopes.length`, then earlier `enqueuedAt`, and dead `pickReadyQueuedTasks` is no longer exported

### Requirement: Upstream Failure Cascade Blocking
The scheduler watchdog SHALL export `cascadeBlockDependents(store, wtRoot, failedSlug)` performing BFS over `queued` tasks to mark transitive dependents as `status: "blocked"` with `blockedBy`, invoke it on lease `failed`/`violation`/`canceled` outcomes and failed queue/Wave-0 dispatches, expire `blocked` entries under `STALE_DONE_MS`, and exclude `blocked` tasks from `queueDepth`.

#### Scenario: SCEN-DAG-03 Upstream failure cascade blocked propagation and clean queueDepth
- **WHEN** an upstream task fails, hits a lease violation, is canceled, or fails dispatch while transitive downstream tasks wait in `queued` state
- **THEN** all transitive queued dependents transition to `status: "blocked"` with `blockedBy` identifying the failed upstream chain, `wave_status.queueDepth` excludes `blocked` tasks, wave-complete wakeups list newly blocked slugs, and `ControlStateStore.prune()` expires `blocked` records with `STALE_DONE_MS`

### Requirement: Provider Spread, True Conflict-Graph Concurrency, and Serial-Chain Overload Guidance
`selectProviderPair` SHALL support `preferDifferentFrom` to spread parallel workers across healthy providers. `isWaveConcurrentReady` SHALL check both `dependsOn` and pairwise `leaseScopesOverlap`. `assessWaveOverload` SHALL also flag width=1 serial chains with overloaded non-`ceshi` tasks lacking `singleWriterReason`.

#### Scenario: SCEN-DAG-04 Provider spread, conflict-graph concurrency, and serial-chain overload guidance
- **WHEN** Wave 0 launches parallel writers with multiple healthy providers, OR `isWaveConcurrentReady` evaluates overlapping vs disjoint Diamond waves, OR `wave_dispatch` receives a width=1 serial chain containing an overloaded non-`ceshi` task without `singleWriterReason`
- **THEN** parallel workers spread across distinct healthy providers when available; `isWaveConcurrentReady` preserves all four prior concurrency-readiness cases, returns `false` for overlapping concurrent scopes, and returns `true` for 3-task Diamond waves; and overloaded serial chains emit `SINGLE_WRITER_OVERLOAD_GUIDANCE`

### Requirement: Parent-Child Lease Provenance & Wave/Continuous Entry Reminders
`classifyCreateIntent` SHALL preserve optional `parentAgentId` and `via` metadata from `pipeline.control` so `checkAdmission` honors the ADR-0019 parent-child lease exemption during `agent.create.before` even for non-coordinator callers on `feat/*`. `evaluateAgentOpenBefore` `toolReminder` SHALL concisely name `plan-wave`, `fromTasks`, and `continuous: true`.

#### Scenario: SCEN-HPS-01 Non-coordinator caller wave_dispatch avoids self-conflict via parentAgentId propagation
- **WHEN** `classifyCreateIntent` classifies an `agent.create.before` request carrying `metadata["pipeline.control"].parentAgentId` and `via` alongside a disjoint `writeScope`
- **THEN** the returned intent includes `parentAgentId` and `via`, and `checkAdmission` exempts the active parent writer from `worktree_concurrency_conflict` during `agent.create.before` even when the caller title omits `coordinator`/`尚书`

#### Scenario: SCEN-HPS-03 Updated toolReminder names plan-wave, fromTasks, and continuous: true
- **WHEN** `evaluateAgentOpenBefore` injects `toolReminder` for an interactive non-worker session
- **THEN** the reminder mentions `plan-wave`, `fromTasks`, and `continuous: true` while preserving existing ADR-0021 routing and `yield_turn` handoff cues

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

### Requirement: Fail-Closed Read-Only Shell Permission Auto-Approval
The plugin control plane SHALL auto-approve strictly verified read-only shell commands via a quote-aware fail-closed classifier (`isSafeReadOnlyShellCommand`) and deny explicit file-write tools on read-only roles (`chanpin`/`anchasi`), without downgrading provider read-only modes (`antigravity` remains in `plan`).

#### Scenario: SCEN-RPA-01 Strict allowlist for read-only shell commands and read-only role write denial
- **WHEN** `evaluatePermissionBefore(req, role)` evaluates a permission request from a tool call
- **THEN** all 9 real `chanpin` read-only commands listed in `proposal.md` (`rg`, `find`, `ls`, `git status -sb`, safe `|` / `&&` / `||` / `;` chains, and benign stderr redirections `2>/dev/null`, `2>&1`, `1>&2`) return `{ behavior: "allow" }`
- **AND** commands containing backticks, `$(`, `<(`, unquoted `${`, newlines (`\r`/`\n`), heredocs (`<<`), non-stderr redirections, dangerous flags (`rg --pre`/`--pre-glob`/`--hostname-bin`, `find -exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint*`/`-fls`, non-`-n ...p` `sed`, `sort -o`/`--output`/`--compress-program`, `git -c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`--output`/`--ext-diff`/`--textconv` or non-read-only subcommands), unsafe env prefixes (`LD_PRELOAD=`, `PATH=`, `GIT_EXTERNAL_DIFF=`, `PAGER=`), or unlisted tools (`awk`, `perl`, `python`, `python3`, `node`, `sh`, `bash`, `zsh`, `xargs`, `tee`, `paseo`, `rm`, `mv`, `cp`, `curl`, `wget`, `env`, `eval`, `exec`) return `null` (fail closed)
- **AND** explicit file-write tools on `chanpin` or `anchasi` return `{ behavior: "deny", ... }`, while `policy.json` keeps `readOnlyModeByProvider.antigravity === "plan"`.

### Requirement: Deduplicated Hook and Watchdog Read-Only Permission Sweep
The plugin server SHALL register `agent.permission.before` and run a watchdog sweep (`sweepReadOnlyPendingPermissions`) in its 30s loop, both reusing a single bounded `requestId`-deduped `handlePermissionRequest` helper so each request is responded to at most once while honoring the bypass kill switch.

#### Scenario: SCEN-RPA-02 Hook and 30s watchdog sweep share bounded requestId dedupe
- **WHEN** an agent emits `agent.permission.before` or retains a `pendingPermissions` entry observed by `sweepReadOnlyPendingPermissions`
- **THEN** `handlePermissionRequest` evaluates the request, calls `paseo.agents.ref(agentId).respondToPermission({ requestId, response })` at most once per `requestId` across hook + sweep, emits minimal telemetry, and skips execution when `isPluginBypassed()` is true
- **AND** a non-safe or unrecognized request is left unanswered (never auto-allowed).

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

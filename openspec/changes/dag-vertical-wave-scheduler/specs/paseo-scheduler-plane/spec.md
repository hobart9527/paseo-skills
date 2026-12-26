## ADDED Requirements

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

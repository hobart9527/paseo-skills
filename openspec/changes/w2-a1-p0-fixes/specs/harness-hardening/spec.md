## MODIFIED Requirements

### Requirement: Control-Plane Liveness, Role Hygiene & Session-Handoff Continuity
The Paseo daemon plugin SHALL prevent permanent concurrency-slot deadlocks, misclassified orchestrator roles, cross-session landing lockouts, stale dispatched queue entries after restart, un-drained queue slots on abnormal close/archive, immediate-reservation collisions in queue picking, duplicate `same_worktree_lease_admitted` telemetry for `wave_dispatch`-managed agents, and overly broad sibling lease exclusions in post-turn diff audits.

#### Scenario: SCEN-HH-05 Watchdog reconciles stale inTurn writers and shangshu is non-writer
- **WHEN** a tracked writer agent remains `inTurn: true` past its staleness threshold while Paseo reports it `idle`, `closed`, `error`, or missing
- **THEN** the watchdog marks `inTurn: false` to release its per-repo writer slot and worktree lock, and `shangshu` orchestrator sessions are classified with `access: "reader"` rather than `"writer"`

#### Scenario: SCEN-HH-06 Session-handoff landing and failed-dispatch rollback
- **WHEN** a new interactive non-worker orchestrator session in the same repository and target feature worktree invokes `slice_land` for an inactive slice created by a prior compacted session
- **THEN** `slice_land` allows landing onto the recorded feature base; and if `slice_dispatch` fails during `ws.agents.create`, the newly prepared slice worktree and `paseo-task-guard.json` are rolled back so no orphaned radar lock remains

#### Scenario: SCEN-HH-15 Queue boot recovery, close/archive drain, reservation collision guard, and temporal sibling window
- **WHEN** the plugin boots with a `dispatched` queue entry, OR a running leased worker agent closes/archives abnormally, OR `pickReadyQueuedTasksForRepo` runs while an immediate reservation holds overlapping scopes, OR `auditLeaseTurn` checks sibling leases after an earlier completed lease finished before the current lease started
- **THEN** `reconcileOnBoot()` resets stale `dispatched` queue records to `"failed"`, `releaseAgent` delegates running leases to `auditLeaseTurn` (canceling the queue row, draining ready queued tasks, and waking the parent when done; or canceling the queue row directly when `paseo` is unavailable), `pickReadyQueuedTasksForRepo` excludes queued tasks overlapping `listImmediateReservations`, and `auditLeaseTurn` only excludes sibling leases that overlap temporally (`other.status === "running" || other.updatedAt >= lease.createdAt`)
- **AND** historical completed leases that ended before the current lease started MUST NOT suppress out-of-scope violation detection

#### Scenario: SCEN-W2A1-06 Single canonical same_worktree_lease_admitted telemetry for managed agents
- **WHEN** `checkAdmission` admits a managed `wave_dispatch` writer with disjoint `writeScope` alongside an active leased sibling
- **THEN** `guards.ts` does not emit a duplicate `same_worktree_lease_admitted` telemetry event

## MODIFIED Requirements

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

## MODIFIED Requirements

### Requirement: DAG Task Queue & Backpressure in `wave_dispatch`
`wave_dispatch` SHALL support DAG writer tasks with backpressure queuing, allow read-only `chanpin` dispatches on default branches, reject `FROZEN_CONTRACT_IN_SCOPE` overlaps, accept constrained module globs, provide atomic `wave_extend_lease`, return `yield_turn` on dispatch/queue, and emit `wave_plan` telemetry with `singleWriterReason` soft-guidance when overloaded. `toolReminder`, `Auto-continue`, and `change_turn_audit.delegated` SHALL reflect ADR-0021.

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

#### Scenario: SCEN-W2A3-02 wave_dispatch returns non-polling yield_turn handoff contract and toolReminder covers both tools
- **WHEN** `wave_dispatch` dispatches or queues at least one task (single-task writer, single-task `chanpin` recon, or batch `tasks: [...]`) (`skills/paseo-pipeline/plugin/server/tools.ts:478`)
- **THEN** both `text` and `structuredContent` include the non-polling async handoff contract (`nextAction: "yield_turn"`, `resume: "automatic"`, `requiresUserInput: false`, and `guidance` instructing the orchestrator to end its turn without sleeping or polling)
- **AND** `guards.ts` `toolReminder` (`skills/paseo-pipeline/plugin/server/guards.ts:507`) names both `slice_review` and `wave_dispatch` as automatic handoff points

#### Scenario: SCEN-W2A3-05 Single-writer overload soft-guidance and wave_plan concurrency telemetry
- **WHEN** `wave_dispatch` receives a single non-`ceshi` writer task touching `>= 8` files or `>= 2` distinct top-level package/layer buckets (e.g. `packages/server` and `packages/web`, while `packages/server/src` + `packages/server/test` share one bucket) without `singleWriterReason` (`>= 10` chars), OR with a valid `singleWriterReason`, OR with a multi-task Wave DAG (`tasks: [...]`) (`skills/paseo-pipeline/plugin/server/tools.ts:324`)
- **THEN** an unreasoned overloaded single-writer dispatch returns `isError: true` with `reasonCode: "SINGLE_WRITER_OVERLOAD_GUIDANCE"`, `fileCount`, `buckets`, and `reasons`, and emits `wave_plan` telemetry with `verdict: "guidance_requested"`
- **AND** valid single-writer dispatches (including `role: "ceshi"`, single-bucket `< 8` files, or provided `singleWriterReason`) and multi-task batches proceed and emit one `wave_plan` telemetry event with `verdict: "scheduled"`, `taskCount`, `concurrentReady`, `singleWriterOverload`, `crossLayer`, and `maxScopeCount`

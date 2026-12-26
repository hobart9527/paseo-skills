## ADDED Requirements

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

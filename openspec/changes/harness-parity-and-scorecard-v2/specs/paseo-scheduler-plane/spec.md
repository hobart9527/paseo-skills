## ADDED Requirements

### Requirement: Parent-Child Lease Provenance & Wave/Continuous Entry Reminders
`classifyCreateIntent` SHALL preserve optional `parentAgentId` and `via` metadata from `pipeline.control` so `checkAdmission` honors the ADR-0019 parent-child lease exemption during `agent.create.before` even for non-coordinator callers on `feat/*`. `evaluateAgentOpenBefore` `toolReminder` SHALL concisely name `plan-wave`, `fromTasks`, and `continuous: true`.

#### Scenario: SCEN-HPS-01 Non-coordinator caller wave_dispatch avoids self-conflict via parentAgentId propagation
- **WHEN** `classifyCreateIntent` classifies an `agent.create.before` request carrying `metadata["pipeline.control"].parentAgentId` and `via` alongside a disjoint `writeScope`
- **THEN** the returned intent includes `parentAgentId` and `via`, and `checkAdmission` exempts the active parent writer from `worktree_concurrency_conflict` during `agent.create.before` even when the caller title omits `coordinator`/`尚书`

#### Scenario: SCEN-HPS-03 Updated toolReminder names plan-wave, fromTasks, and continuous: true
- **WHEN** `evaluateAgentOpenBefore` injects `toolReminder` for an interactive non-worker session
- **THEN** the reminder mentions `plan-wave`, `fromTasks`, and `continuous: true` while preserving existing ADR-0021 routing and `yield_turn` handoff cues

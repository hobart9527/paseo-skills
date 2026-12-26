## ADDED Requirements

### Requirement: Active Peer Worktree Suppression in Turn-End Auto-Continue
`auditMainSessionTurn` SHALL suppress turn-end audit and `Auto-continue` whenever another active agent (`a.agentId !== agent.id`) is currently occupying `wt.wtRoot` (either via `store.findActiveInWorktree(wt.wtRoot)` or an `inTurn` agent whose `activeWorktree` matches `wt.wtRoot`), while preserving single-agent `Auto-continue` behavior. `change_turn_audit.delegated` SHALL accurately attribute branch leases and autonomous orchestrator provenance without breaking existing tests.

#### Scenario: SCEN-HPS-02 Active peer in worktree suppresses false parent Auto-continue and preserves single-agent behavior
- **WHEN** `auditMainSessionTurn` runs while another active agent (`a.agentId !== agent.id`) occupies `wt.wtRoot` (either registered in `findActiveInWorktree` or `inTurn` with matching `activeWorktree`)
- **THEN** it returns `{ audited: false, continued: false }` without emitting `auto_continue`; when no peer occupies `wt.wtRoot`, single-agent `Auto-continue` and `delegated` telemetry continue operating as expected

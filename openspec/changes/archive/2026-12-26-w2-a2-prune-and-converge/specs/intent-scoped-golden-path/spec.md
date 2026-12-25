## ADDED Requirements

### Requirement: Long-Lived Session Hygiene Warning on Multi-Change Sessions
`change_start` SHALL track `changesStartedBranches` on orchestrator agent records and emit `sessionHygieneWarning` with `sessionChangesCount` when the same orchestrator session starts a 2nd+ distinct feature branch.

#### Scenario: SCEN-W2A2-06 Session hygiene warning on 2nd feature branch
- **WHEN** the same orchestrator agent invokes `change_start` for a 2nd distinct `feat/*` branch
- **THEN** the response text and `structuredContent` include `sessionHygieneWarning` and `sessionChangesCount: 2`.

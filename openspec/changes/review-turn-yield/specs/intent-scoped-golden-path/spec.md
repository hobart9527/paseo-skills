## ADDED Requirements

### Requirement: Review turn handoff and version-bound results
The orchestrator SHALL release its turn after successful asynchronous review dispatch when no independent work remains and resume automatically from a non-interrupting notification. A notification is not authority to act or merge.

#### Scenario: SCEN-RTY-01 Yield without polling
- **WHEN** an orchestrator dispatches a review successfully
- **THEN** both text and structured responses direct it to end the turn without polling, sleeping or asking for input; standalone long Node timer waits are rejected without blocking normal scripts.

#### Scenario: SCEN-RTY-02 Recover a missed wake
- **WHEN** the reviewer completes and the host rejects the first wake
- **THEN** the watchdog retries a pending wake across restart without recording another verdict or duplicating a successful send. Wake delivery never interrupts the parent or contains executable repair or approval instructions.

#### Scenario: SCEN-RTY-03 Guard result consumption
- **WHEN** the dispatching parent redeems the reviewer attempt for its current branch and SHA
- **THEN** it receives the complete captured report including late findings and structured verdict, counts, phase and budget information; an unrelated caller, duplicate, replaced attempt or outdated checkout receives no actionable result.

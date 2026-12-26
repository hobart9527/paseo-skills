## ADDED Requirements

### Requirement: Executable Golden Path Chain Invariants (`INV-01..10`)
The repository SHALL maintain an executable chain-invariants test suite (`skills/paseo-pipeline/test/chain-invariants.test.mjs`) and matching architecture document (`docs/architecture/execution-chain-and-invariants.md`) locking SSOT parity, non-polling handoff, pending-spec lock, GC safety, and continuous vs confirmation completion contracts.

#### Scenario: SCEN-W2A4-05 Executable handoff, pending-spec lock, and GC safety invariants
- **WHEN** `chain-invariants.test.mjs` exercises `INV-05..07`: `wave_dispatch` handoff contract, `bind-change --pending` write-boundary enforcement, and `entropy-gc` dry-run/apply safety (`skills/paseo-pipeline/plugin/server/tools.ts:505`, `skills/paseo-pipeline/lib/hook-core.mjs:270`)
- **THEN** `wave_dispatch` returns `{ nextAction: "yield_turn", resume: "automatic", requiresUserInput: false }`, `bind-change --pending` blocks non-`openspec/` writes until binding completes, and `entropy-gc` never deletes dirty/unmerged worktrees or local branches

#### Scenario: SCEN-W2A4-06 Executable review-consumption completion contract and SSOT lockstep
- **WHEN** `chain-invariants.test.mjs` exercises `INV-08..10`: `wave_status({ consumeReviewAgentId })` on final `PASS` with `continuous: true` vs `false`, plus read-only mode SSOT parity across `policy.json`, `lib/hook-core.mjs`, and `plugin/server/config.ts`
- **THEN** `continuous: true` returns `auto_ship_local_and_continue` while `false`/absent returns `ready_for_delivery_confirmation` with `proofOfWorkCommand`, and all three SSOT sources return identical read-only mode mappings

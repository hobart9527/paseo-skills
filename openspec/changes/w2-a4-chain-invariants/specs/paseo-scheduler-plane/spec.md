## ADDED Requirements

### Requirement: Provider-Aware Read-Only Mode SSOT & Batch `wave_dispatch` Total-Failure Fail-Closed
The scheduler and guard layers SHALL resolve read-only agent `modeId` from `policy.json#readOnlyModeByProvider` (`antigravity: "plan"`, `claude: "plan"`, `codex: "auto"`), mirrored identically in `config.ts` and `lib/hook-core.mjs`, never returning invalid `"read-only"` for known providers. When a batch `wave_dispatch` fails every task with zero dispatched and zero queued items, it SHALL return `isError: true`, `structuredContent.ok === false`, and `stage: "batch-dispatch-failed"`.

#### Scenario: SCEN-W2A4-01 Provider-aware read-only mode SSOT across scheduler and failovers
- **WHEN** `resolveReadOnlyModeForProvider`, `dispatchReadOnlyWorker`, `evaluateAgentCreateBefore`, or `tool-guard-hook.mjs#applyProviderCircuitBreaker` selects a read-only mode for `antigravity`, `claude`, `codex`, or an unknown custom provider (`skills/paseo-pipeline/plugin/server/policy.json:1`, `skills/paseo-pipeline/plugin/server/scheduler.ts:397`, `skills/paseo-pipeline/plugin/server/guards.ts:381`, `skills/paseo-pipeline/hooks/tool-guard-hook.mjs:199`)
- **THEN** `antigravity` resolves to `"plan"`, `claude` resolves to `"plan"`, `codex` resolves to `"auto"` (even if the profile or original mode was `"full-access"` or `"read-only"`), and every mapped value in `policy.json#readOnlyModeByProvider` exists in the verified Paseo provider mode catalog without ever producing `"read-only"` for those 3 providers
- **AND** unknown custom providers preserve `preferredMode` if it is `"plan"` or `"read-only"`, otherwise defaulting to `"plan"`

#### Scenario: SCEN-W2A4-02 Batch `wave_dispatch` total failure returns fail-closed error
- **WHEN** `wave_dispatch` runs in batch mode (`tasks: [...]`) and every task fails so `dispatched.length === 0` and zero tasks remain `status: "queued"` (`skills/paseo-pipeline/plugin/server/tools.ts:522`)
- **THEN** it returns `isError: true` with `structuredContent.ok === false`, `stage: "batch-dispatch-failed"`, `failedCount`, and `dispatched`/`queued` details instead of `ok: true` or `dispatchMode: "queued_dag"`

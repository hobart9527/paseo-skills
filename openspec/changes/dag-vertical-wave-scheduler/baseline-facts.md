# Baseline Facts

- Generated: 2026-12-26T01:47:31Z | Change: `dag-vertical-wave-scheduler` | Branch: `feat/dag-vertical-wave-scheduler` | HEAD: `c7f0c63` | Base: `main`

## Existing Capabilities

Reuse existing capabilities via `## ADDED Requirements` deltas only (no duplicated new capability dir):

- `paseo-scheduler-plane` (openspec/specs/paseo-scheduler-plane/spec.md): Native Paseo agent scheduling plane (`wave_dispatch`, DAG queue backpressure, provider router, lifecycle & pruning).
- `sdd-contract-enforcement` (openspec/specs/sdd-contract-enforcement/spec.md): OpenSpec `parseTier2Tasks`, `checkContractStructure`, and contract-before-code enforcement.
- `harness-scorecard-and-principles` (openspec/specs/harness-scorecard-and-principles/spec.md): Read-only `scorecard` observability and D7 production LOC governance.

## Verified Code Facts

- `skills/paseo-pipeline/lib/openspec.mjs:400` defines `parseTier2Tasks(text)` parsing `dependsOn`, `writeScope`, `entry`, `verifyWith`, `acceptance`, `scenarios`, `deferred`, and `scopeReason`, without parsing `Wave:`, `dependsOnList`, or `Role:`.
- `skills/paseo-pipeline/lib/openspec.mjs:665` defines `checkContractStructure(...)` which checks scope overlap advisories but does not run topological/cycle/dangling/duplicate DAG validation.
- `skills/paseo-pipeline/pipeline-run.mjs:39` defines the `DIRECT` subcommand dispatch map without a `plan-wave` entry.
- `skills/paseo-pipeline/lib/scorecard.mjs:292` sets `repoFilterRoot = repo ? (primaryFromCommon || root || targetCwd) : null`, defaulting to global unscoped telemetry even inside a git repository.
- `skills/paseo-pipeline/plugin/server/state.ts:38` defines `QueuedWaveTask.status` as `"queued" | "dispatched" | "completed" | "failed" | "canceled"` with no `"blocked"` state, and `skills/paseo-pipeline/plugin/server/state.ts:106` prunes terminal queue entries under `STALE_DONE_MS` (`skills/paseo-pipeline/plugin/server/state.ts:49`).
- `skills/paseo-pipeline/plugin/server/scheduler.ts:36` defines `assessSingleWriterOverload(scopes, role)` and `skills/paseo-pipeline/plugin/server/scheduler.ts:58` defines `isWaveConcurrentReady(tasks)` which only compares `dependsOn` signature strings without checking pairwise `leaseScopesOverlap`.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:176` defines `selectProviderPair(...)` without `preferDifferentFrom`, and `skills/paseo-pipeline/plugin/server/scheduler.ts:240` defines `pickReadyQueuedTasksForRepo(store, repoRoot, availableSlots)` draining strictly FIFO by `enqueuedAt`.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:287` exports dead `pickReadyQueuedTasks` with zero production or test callers.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:323` defines `dispatchLeasedWorker(...)` capturing dirty baseline and selecting provider per call without `precomputedBaseline` or `preferDifferentFrom`.
- `skills/paseo-pipeline/plugin/server/tools.ts:389` invokes `assessSingleWriterOverload` only for single-task dispatches, and `skills/paseo-pipeline/plugin/server/tools.ts:494` dispatches immediate Wave 0 writers sequentially inside a `for ... await` loop.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:580` drains queued tasks via `pickReadyQueuedTasksForRepo` inside `auditLeaseTurn` without cascading failures to transitive queued dependents.
- `skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs:44` transpiles a hardcoded 6-file plugin server list `['config', 'state', 'guards', 'scheduler', 'watchdog', 'tools']` (no new `.ts` files may be added under `plugin/server/`).
- Baseline production LOC via `scorecard --days 7 --json` at `c7f0c63` is `13338` across `35` files.

## Affected Existing Tests

- `skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs` (`SCEN-W2A3-05`, `SCEN-W2A3-06`, `SCEN-W2A3-08`)
- `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs` (`SCEN-HSP-01`, `SCEN-HSP-02`, `SCEN-HSP-05`)
- `skills/paseo-pipeline/test/golden-path-scheduler.test.mjs`
- `skills/paseo-pipeline/test/chain-invariants.test.mjs`

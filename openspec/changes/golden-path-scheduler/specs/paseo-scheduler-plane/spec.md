# paseo-scheduler-plane Specification

## Purpose
Introduce a native Paseo agent scheduling plane inside `paseo-pipeline-control` that routes work by capability × quota × heterogeneity, manages DAG task queues with concurrency backpressure, reuses warm sessions safely, aligns workspace lifecycle archiving, and drives One-In-One-Out pruning of redundant dual-track code.

## ADDED Requirements

### Requirement: Capability, Quota & Heterogeneity Router
The scheduler SHALL route implementer and reviewer dispatches across healthy providers using `paseo.providers.listUsage()` and `paseo.providers.diagnostic()` when available (degrading gracefully when absent or failing), skipping cooling-down or quota-exhausted providers and enforcing `reviewer.family !== implementer.family`.

#### Scenario: SCEN-GPS-01 Quota-aware heterogeneous routing with graceful SDK fallback
- **WHEN** the scheduler selects a reviewer or worker and usage/diagnostic data reports the primary provider is unavailable or nearly exhausted (OR when `listUsage`/`diagnostic` throws or is absent)
- **THEN** unhealthy/exhausted providers are skipped in favor of a healthy fallback enforcing `reviewer.family !== implementer.family`; when SDK telemetry is unavailable, routing falls back cleanly to profile + cooldown health without crashing

### Requirement: DAG Task Queue & Backpressure in `wave_dispatch`
`wave_dispatch` SHALL accept both single-task calls (backward compatible) and batch/dependency task submissions, automatically queuing tasks behind `maxConcurrentWriters` backpressure instead of failing outright, draining ready tasks when slots release, and emitting one wave-complete summary wake.

#### Scenario: SCEN-GPS-02 Backpressure queuing and dependency draining
- **WHEN** `wave_dispatch` receives tasks exceeding `maxConcurrentWriters` or tasks declaring `dependsOn` prerequisites
- **THEN** tasks beyond the writer cap or with unsatisfied dependencies enter `queued` state with `queueWaitMs` tracking rather than returning a hard `concurrency-cap` error; as active leases complete, the scheduler automatically dispatches the next ready tasks and emits a single wave-complete wakeup once all queued and active tasks finish

### Requirement: Warm Reviewer Reuse & Tier 2-Lite Placeholder-Free Briefs
The review plane SHALL persist structured `BLOCKED` findings (`p0`/`p1` entries, `sha`, `agentId`, `reviewWorktree`, `providerPair`, `round`), warm-reuse the existing `anchasi` session with `priorFindings` and `prevSha..HEAD` fix diff on R2/R3 (falling back to cold start with the same delta injection if unavailable), and populate `Tier 2-Lite` (`mode: "none"`) briefs from binding reason, commit messages, and `diff --stat` without leaving `<R1..R5>` placeholders.

#### Scenario: SCEN-GPS-03 Warm delta recheck and placeholder-free Tier 2-Lite briefs
- **WHEN** a branch receives a `BLOCKED` review at `R1` and re-invokes `slice_review` at `R2`, OR runs `brief.mjs tier2-review` on a `Tier 2-Lite` (`mode: "none"`) branch
- **THEN** `R2` sends only `priorFindings` plus `prevSha..HEAD` diff to the reused `anchasi` agent (or cold-start replacement with identical delta constraints) with `reviewerReused` and `reviewRound` recorded, and `Tier 2-Lite` briefs contain zero unfilled `<R1..R5>`/`<evidence per R;...>`/`<files / functions>` placeholder tokens

### Requirement: Workspace Lifecycle Archiving & Zero-Bloat Pruning
Releasing a review snapshot or completed temporary worker/slice workspace SHALL attempt to archive the associated Paseo workspace so deleted folders do not accumulate as orphan workspaces. Production code MUST achieve a net LOC reduction relative to the 13,004 LOC baseline by removing/collapsing redundant dual-track logic.

#### Scenario: SCEN-GPS-04 Snapshot release archives workspace and routing metadata stays explicit
- **WHEN** a review snapshot finishes or fails during dispatch, OR `change_start` / `wave_status` reports orchestration state
- **THEN** `releaseSnapshotWorktree` invokes workspace archive cleanup alongside `git worktree remove` (tolerating archive errors without blocking release), and `change_start`/`wave_status` expose routing mode (`<=3` files fast-path vs delegated wave), queue depth, active leases, and reviewer reuse metadata; prod LOC strictly decreases below the 13,004 baseline

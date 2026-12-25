# harness-hardening Specification Delta

## MODIFIED Requirements

### Requirement: Unbounded Explicit-Scope Context & Test Telemetry Isolation
Scope dependency analysis, JIT symbol context, CLI provider health checks, and telemetry emission SHALL operate reliably on large repositories and isolated test runs.

#### Scenario: SCEN-HH-02 Explicit scopes bypass 250-file repo walk truncation
- **WHEN** `matchedScopeCodeFiles`, `summarizeScopeSymbols`, or `extractScopeReadDependencies` receives explicit file or directory scope paths in a repository with more than 250 files
- **THEN** the explicit scope files are resolved directly from the filesystem without being dropped by the 250-file repo-wide walk cap, and their 1-hop imported dependencies and symbol outlines are returned

#### Scenario: SCEN-HH-03 Test runs do not pollute production harness telemetry
- **WHEN** `emitTelemetry` runs under `node --test` (`NODE_TEST_CONTEXT` set) OR from a `cwd` inside `os.tmpdir()`, `/tmp/`, `/var/folders/`, `/private/var/folders/`, or a test fixture directory without an explicit `PIPELINE_TELEMETRY_FILE` — including inside subprocesses launched via `verify-runner.mjs#runShell`
- **THEN** `runShell` preserves `NODE_TEST_CONTEXT` for child processes, no record is appended to `~/.paseo/harness-metrics.jsonl`, while explicit `PIPELINE_TELEMETRY_FILE` invocations still write normally and emit observability fields (`reviewRound`, `reviewerReused`, `dispatchMode`, `queueWaitMs`, `delegated`) when supplied

#### Scenario: SCEN-HH-04 Provider circuit breaker matches both canonical pair and bare provider cooldowns
- **WHEN** a provider cooldown entry is stored under a canonical `provider/model` key or a bare `provider` prefix key, OR an agent fails with model-unavailable/no-access (`selected model ... may not exist | not have access`), `unrecognized_model`, auth-expiry, or silent empty exit
- **THEN** `isProviderCoolingDown("prov-a/model-x")` returns true in both CLI and plugin, `PROVIDER_FAULT_RE` trips the circuit breaker with cooldown, and the scheduler selects the next healthy fallback pair

### Requirement: 1-Hop Async Review Tool & Automatic Merged-Slice Cleanup
The plugin control plane SHALL support 1-hop asynchronous independent review with warm delta rechecks and archive temporary review snapshot workspaces on release.

#### Scenario: SCEN-HH-07 1-hop async slice_review lifecycle
- **WHEN** an orchestrator invokes `slice_review` on a clean committed branch, receives `BLOCKED`, fixes findings on a new commit, and re-invokes `slice_review`
- **THEN** the control plane persists structured P0/P1 findings (`sha`, `agentId`, `reviewWorktree`, `providerPair`, `round`), prefers warm-reusing the prior `anchasi` session with `priorFindings` and `prevSha..HEAD` fix diff (falling back to a cold-started heterogeneous reviewer carrying the exact same delta constraint if unavailable), never emits raw `<R1..R5>` placeholders on `Tier 2-Lite` (`mode: "none"`) branches, and archives the Paseo workspace when releasing the snapshot worktree

#### Scenario: SCEN-HH-08 Safe slice worktree cleanup and single-source next-wave cues
- **WHEN** `land-slice` lands a `slice/*` branch onto a linked feature branch via `MergeTrain`
- **THEN** `land-slice` returns structured `nextWave` task readiness computed by `lib/openspec.mjs#parseTier2Tasks` (removing duplicate regex parsing from `merge-train.ts`) and removes the merged `slice/*` worktree + archives its idle local Paseo workspace once ancestor merge is verified, while preserving non-slice branches and refusing default-branch cleanup

## REMOVED Requirements

### Requirement: Dual-track default slice_dispatch / MergeTrain duplication
- **Reason:** Live telemetry recorded `wave_dispatch = 0` and heavy dual-track maintenance pushed prod LOC to 13,004. ADR-0019/0021 standardize on single-worktree file-lease DAG scheduling with one unified control plane.
- **Retirement invariant:** `slice-dispatch.mjs` / duplicate `MergeTrain` orchestration logic and duplicated policy/telemetry/guard helpers between `config.ts` and `hook-core.mjs` are pruned or collapsed into shared owners with a net prod LOC reduction against the 13,004 baseline.

# harness-hardening Specification

## Purpose

Harden the Paseo micro-slice golden path, eliminate control-plane deadlocks and blind spots, bring independent review into the 1-hop async plugin control plane, and prune high-friction or dead harness code without losing hard safety invariants.

- **Invariants:** Hard safety boundaries (scope lock, non-default landing, 1+1 review budget, cross-provider diff-scope audit, no self-review) remain enforced. Default branch merges and destructive branch deletions remain human-gated.

## Requirements

### Requirement: Single-Pass Drift-Synced Slice Verification
The merge pipeline SHALL avoid running duplicate full verification suites when landing a clean unreviewed `slice/*` branch onto a drifted non-default feature branch.

#### Scenario: SCEN-HH-01 Pre-verify drift sync eliminates duplicate verify on parallel slices
- **WHEN** `runTier2Ship` lands a clean `slice/*` branch onto a drifted non-default feature branch with no pre-sync `PASS` review signoff
- **THEN** `runTier2Ship` merges the drifted feature base into the slice branch before executing `tier2-verify`, runs verification once on the synced tip, and fast-forwards the feature branch without running a second post-drift verification pass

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

### Requirement: Control-Plane Liveness, Role Hygiene & Session-Handoff Continuity
The Paseo daemon plugin SHALL prevent permanent concurrency-slot deadlocks, misclassified orchestrator roles, cross-session landing lockouts, stale dispatched queue entries after restart, un-drained queue slots on abnormal close/archive, immediate-reservation collisions in queue picking, duplicate `same_worktree_lease_admitted` telemetry for `wave_dispatch`-managed agents, and overly broad sibling lease exclusions in post-turn diff audits.

#### Scenario: SCEN-HH-05 Watchdog reconciles stale inTurn writers and shangshu is non-writer
- **WHEN** a tracked writer agent remains `inTurn: true` past its staleness threshold while Paseo reports it `idle`, `closed`, `error`, or missing
- **THEN** the watchdog marks `inTurn: false` to release its per-repo writer slot and worktree lock, and `shangshu` orchestrator sessions are classified with `access: "reader"` rather than `"writer"`

#### Scenario: SCEN-HH-06 Session-handoff landing and failed-dispatch rollback
- **WHEN** a new interactive non-worker orchestrator session in the same repository and target feature worktree invokes `slice_land` for an inactive slice created by a prior compacted session
- **THEN** `slice_land` allows landing onto the recorded feature base; and if `slice_dispatch` fails during `ws.agents.create`, the newly prepared slice worktree and `paseo-task-guard.json` are rolled back so no orphaned radar lock remains

#### Scenario: SCEN-HH-15 Queue boot recovery, close/archive drain, reservation collision guard, and temporal sibling window
- **WHEN** the plugin boots with a `dispatched` queue entry, OR a running leased worker agent closes/archives abnormally, OR `pickReadyQueuedTasksForRepo` runs while an immediate reservation holds overlapping scopes, OR `auditLeaseTurn` checks sibling leases after an earlier completed lease finished before the current lease started
- **THEN** `reconcileOnBoot()` resets stale `dispatched` queue records to `"failed"`, `releaseAgent` delegates running leases to `auditLeaseTurn` (canceling the queue row, draining ready queued tasks, and waking the parent when done; or canceling the queue row directly when `paseo` is unavailable), `pickReadyQueuedTasksForRepo` excludes queued tasks overlapping `listImmediateReservations`, and `auditLeaseTurn` only excludes sibling leases that overlap temporally (`other.status === "running" || other.updatedAt >= lease.createdAt`)
- **AND** historical completed leases that ended before the current lease started MUST NOT suppress out-of-scope violation detection

#### Scenario: SCEN-W2A1-06 Single canonical same_worktree_lease_admitted telemetry for managed agents
- **WHEN** `checkAdmission` admits a managed `wave_dispatch` writer with disjoint `writeScope` alongside an active leased sibling
- **THEN** `guards.ts` does not emit a duplicate `same_worktree_lease_admitted` telemetry event

### Requirement: 1-Hop Async Review Tool & Automatic Merged-Slice Cleanup
The plugin control plane SHALL support 1-hop asynchronous independent review with warm delta rechecks and archive temporary review snapshot workspaces on release.

#### Scenario: SCEN-HH-07 1-hop async slice_review lifecycle
- **WHEN** an orchestrator invokes `slice_review` on a clean committed branch, receives `BLOCKED`, fixes findings on a new commit, and re-invokes `slice_review`
- **THEN** the control plane persists structured P0/P1 findings (`sha`, `agentId`, `reviewWorktree`, `providerPair`, `round`), prefers warm-reusing the prior `anchasi` session with `priorFindings` and `prevSha..HEAD` fix diff (falling back to a cold-started heterogeneous reviewer carrying the exact same delta constraint if unavailable), never emits raw `<R1..R5>` placeholders on `Tier 2-Lite` (`mode: "none"`) branches, and archives the Paseo workspace when releasing the snapshot worktree

#### Scenario: SCEN-HH-08 Safe slice worktree cleanup and single-source next-wave cues
- **WHEN** `land-slice` lands a `slice/*` branch onto a linked feature branch via `MergeTrain`
- **THEN** `land-slice` returns structured `nextWave` task readiness computed by `lib/openspec.mjs#parseTier2Tasks` (removing duplicate regex parsing from `merge-train.ts`) and removes the merged `slice/*` worktree + archives its idle local Paseo workspace once ancestor merge is verified, while preserving non-slice branches and refusing default-branch cleanup

### Requirement: Pruning Over-Engineered Guards & Aligning SSOT
High-friction redundant guards and dead code SHALL be removed and documentation/prompt contracts aligned to one source of truth.

#### Scenario: SCEN-HH-09 Remove PreToolUse Bash file-read hard deny and dead role exports
- **WHEN** an agent runs a read-only Bash command such as `cat`, `sed -n`, `head`, or `tail`
- **THEN** `tool-guard-hook.mjs` allows it through (relying on `tool-output-hook.mjs` O(1) compaction), while still blocking Bash write-escapes, slice merge bypasses, and busy-wait polling; dead `workerBudgetForRole` and `recommendedWorkerRole` exports are removed from `lib/roles.mjs`

#### Scenario: SCEN-HH-10 Fix boundNone inheritance, shift-left worker self-check, and sync docs/ADR-0017
- **WHEN** `dispatch-slice` inherits a `none` contract binding and compiles a slice brief
- **THEN** the `none` reason is preserved accurately into child binding, the slice brief includes the pre-commit SCEN/4-baseline self-check and aligned 120-step hard cap, and `SKILL.md`, `plugin/OVERVIEW.md`, `README.md`, `docs/ARCHITECTURE.md`, and `ADR-0017` reflect the hardened golden path

### Requirement: Provable Subpackage Verify Commands and Base-Worktree Context Compilation
`lib/verify-runner.mjs` SHALL accept `--prefix`, `--filter`, `--cwd`, `-C`, and `--workspace` value-taking flags in `proveVerifyCommand` and execute generated monorepo subpackage Vitest/Jest narrow commands from the subpackage cwd. `dispatchSlice` SHALL compile context, RW-Scope dependencies, and incremental verify commands from `baseWt` when present rather than `originRoot`.

#### Scenario: SCEN-P0-06 Verify-runner accepts value-taking flags and fixes subpackage cwd
- **WHEN** `proveVerifyCommand` validates commands containing `--prefix <dir>`, `--filter <pkg>`, or `--cwd <dir>` (including commands emitted by `buildNarrowTestCommandsForFiles` / `discoverIncrementalVerifyCommands` for subpackage Vitest/Jest)
- **THEN** `proveVerifyCommand` returns `ok: true` and generated subpackage narrow commands change working directory to the subpackage so relative test paths resolve cleanly

#### Scenario: SCEN-P0-10 dispatchSlice compiles context and RW-Scope from target base worktree
- **WHEN** `dispatchSlice` runs for a slice targeting a non-default feature branch whose linked worktree (`baseWt`) contains newly landed modules/exports/tests not present on `main`
- **THEN** `readScopes`, `scopeOutline`, `importedSigs`, `repoMap`, `harnessCfg`, and `discoverIncrementalVerifyCommands` are read from `baseWt` rather than `originRoot`

### Requirement: Single Risk-Scan Non-Behavioral Filter (One-In, One-Out)
`lib/risk-scan.mjs` SHALL retire the permissive `NON_BEHAVIORAL_LINE` regex and unify on `STRICT_NON_BEHAVIORAL` so arbitrary `console.log(...)` / `logger.info(...)` calls can never downgrade hard risk hits.

#### Scenario: SCEN-P0-05 Arbitrary logging calls cannot downgrade hard risk hits
- **WHEN** `scanChanges` evaluates a modified `auth` or `concurrency` file whose hunk contains `console.log(doSecretMutation())` or `logger.info(tokenValue)`
- **THEN** `reviewRequired` remains `true` with the hard risk class preserved, and the permissive `NON_BEHAVIORAL_LINE` filter is retired in favor of `STRICT_NON_BEHAVIORAL`

### Requirement: Ordinary interactive sessions share a worktree without weakening managed admission
The control plane SHALL retire unconditional writer-versus-writer denial only when both sides are ordinary interactive sessions in an unmanaged worktree. Write capability is not proof of a Pipeline assignment. Keep access classification and active records for independent review and managed admission. Apply one policy at creation, interactive reopen and warm turns, across providers. No file locks, prompt parsing, new hooks, commands or global bypass.

#### Scenario: SCEN-HH-11 Ordinary writers can start, resume and continue
- **WHEN** a top-level ordinary writer is active and another ordinary writer in the same primary checkout or unmanaged linked feature worktree is created, reopened or starts a warm turn, including from a subdirectory or another provider
- **THEN** the plugin SHALL allow all three paths without stopping either agent, recording a denial or demoting either writer. Full access, a missing title, a provider/model matching a worker profile, or plugin-generated control metadata alone MUST NOT turn an ordinary writer into a managed worker. Existing top-level records with null role, no parent and no assignment remain ordinary.

#### Scenario: SCEN-HH-12 One best-effort warning per overlapping turn
- **WHEN** an ordinary writer starts a turn alongside one or more other active ordinary writers in that worktree
- **THEN** the plugin SHALL request one nonblocking user notification for the incoming turn identifying the shared worktree and advising isolated worktrees for concurrent edits. Creation and reopen MUST NOT duplicate the warning. Failed notification delivery MUST NOT trigger termination or denial. Ignore self, readers, idle or finished peers and other worktrees; when the peer turn ends, a subsequent solo turn MUST NOT warn.

#### Scenario: SCEN-HH-13 Managed writer conflicts take precedence in either order
- **WHEN** either writer is a Pipeline worker (explicit assignment, worker dispatch or slice identity), or the target is a guarded task or linked slice/task worktree, and another writer is active in the same worktree, including a mixed set of ordinary and managed peers
- **THEN** admission SHALL still reject creation and interactive reopen with `worktree_concurrency_conflict` and stop the conflicting newcomer on a warm turn, retaining exclusion on unconfirmed stop. Check all active peers, not just the first. Existing per-repository slice caps and nested worker restrictions MUST remain enforced.

#### Scenario: SCEN-HH-14 Review isolation remains symmetric
- **WHEN** an ordinary or managed writer encounters an active reviewer in the same worktree, or an independent reviewer encounters an active writer, or a writer targets a detached review snapshot
- **THEN** the plugin SHALL preserve hard exclusion at create, reopen and warm turn, without a soft-warning fallback. Reviewer-only snapshots, review budget, reader and orchestrator behavior MUST remain unchanged.

### Requirement: Write-Mode Profile Role Classification Hygiene
The Paseo daemon plugin SHALL NOT classify a write-mode session (`full-access`, `auto`, `bypassPermissions`, `accept-edits`) as `role: "chanpin", access: "reader"` merely because its provider/model matches `agent_profile_chanpin` when it lacks an explicit `pipeline.role=chanpin` label, `[Recon]` / `[Pipeline] chanpin` title, or strict read-only mode (`plan`/`read-only`).

#### Scenario: SCEN-W2A2-04 Write-mode Gemini Helium session not misclassified as chanpin reader
- **WHEN** `classifyCreateIntent` evaluates an `antigravity/gemini-helium` session in `full-access` mode without `pipeline.role=chanpin` or `[Recon]` title
- **THEN** its classified `access` is `"writer"` and `role` is NOT `"chanpin"`.

### Requirement: Zero-Conflict Repo Map in Common Git Dir
Auto-generated repo maps SHALL be written to `<commonGitDir>/paseo-repo-map.md` (never tracked `openspec/repo-map.md` unless `--tracked` is explicitly passed to `repo-map --write`), and `loadRepoMap` SHALL read `<commonGitDir>/paseo-repo-map.md` first with fallback to committed `openspec/repo-map.md` or `docs/repo-map.md`.

#### Scenario: SCEN-W2A2-05 Zero-conflict repo map stored inside git common dir
- **WHEN** `prepare-author` runs on a repository worktree
- **THEN** the generated repo map is written to `<commonGitDir>/paseo-repo-map.md` with zero tracked `openspec/repo-map.md` diff, and `loadRepoMap` reads it while still falling back to committed `openspec/repo-map.md` when absent.

### Requirement: Busy-Wait Timer Bypass Hardening in Bash Guard
The CLI bash guard SHALL block pure Node (`setTimeout` / `Atomics.wait`) and Python (`time.sleep`) busy-wait timer scripts with delays `>= 15s` (`15000ms`), while continuing to allow short waits (`< 15s`) and scripts with real I/O or tool logic.

#### Scenario: SCEN-W2A3-01 Busy-wait guard blocks pure Node and Python timer waits >=15s while allowing real scripts
- **WHEN** `isBusyWaitPolling` inspects standalone Node `-e`/`--eval` scripts calling `setTimeout(..., delay >= 15000)` (numeric, underscore, or simple product, with noop or `console.log`/`process.stdout.write`/`process.exit` callbacks and no I/O/tool logic), standalone `Atomics.wait(..., >= 15000)`, or standalone `python`/`python3 -c` scripts containing only `import time`, `time.sleep(>= 15)`, and optional `print(...)` (`skills/paseo-pipeline/lib/bash-guard.mjs:466`)
- **THEN** `isBusyWaitPolling` returns `true` for those pure timer waits
- **AND** short delays (`< 15s` / `< 15000ms`) and real test/I/O scripts containing `fs.`, `fetch`, `http`, `https`, `spawn`, `exec`, `require(`, `import(`, `sqlite`, `git`, or arbitrary callbacks such as `run()` MUST return `false`

### Requirement: Segmented Multi-Change `pre-push` Gate Verification
`hooks/pre-merge-commit-gate.mjs` SHALL partition multi-commit `pre-push` ranges into contiguous zero-gap per-Change segments via `buildCandidateShasForCommit` and `partitionPushSegments`, evaluating every segment independently via `evaluateRangeGate` so valid sequential Changes pass while unreviewed high-risk commits cannot be smuggled before or after a signed merge.

#### Scenario: SCEN-W2A4-03 Segmented pre-push passes sequential valid Changes and blocks smuggling
- **WHEN** `pre-merge-commit-gate.mjs --hook=pre-push` evaluates a push containing two sequential Changes on `main` (signed+archived high-risk Change A followed by low-risk Change B, or two signed+archived high-risk Changes A+B), OR an unreviewed high-risk Change appended after a signed Change, OR an unreviewed high-risk commit placed immediately before a signed `--no-ff` merge commit (`skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs:211`)
- **THEN** valid multi-Change pushes exit `0` after every segment passes independently, while pushes containing an unreviewed high-risk segment (either after a signed Change or right before a signed `--no-ff` merge commit) exit non-zero

### Requirement: Aligned Principles, Skill, and Plugin Overview Docs
`docs/architecture/harness-principles-and-north-star.md`, `skills/paseo-pipeline/SKILL.md`, and `skills/paseo-pipeline/plugin/OVERVIEW.md` SHALL stay aligned with the landed G3, G2a, and Scorecard v2 behavior while preserving valid relative links and all existing doc assertions.

#### Scenario: SCEN-HPS-06 Principles, SKILL.md, and plugin OVERVIEW.md match landed behavior with valid links
- **WHEN** the docs alignment verification checks `harness-principles-and-north-star.md`, `SKILL.md`, and `plugin/OVERVIEW.md`
- **THEN** all three reflect the landed sub-orchestrator/G2a/Scorecard v2 updates, keep G1 and G4-G7 accurately tracked, resolve all local relative markdown links, and keep `docs/ARCHITECTURE.md` and prior scenario assertions intact

### Requirement: Complete `tier2-ship --cleanup` Exit Lifecycle & Primary Telemetry Repo
`tier2-ship` SHALL attribute `tier2_ship` telemetry to the primary repository root (never a linked `*-wt-*` worktree basename), and when `--cleanup` removes a merged worktree it SHALL safely delete the merged branch (`git branch -d`), prune worktree metadata, and best-effort archive matching Paseo workspaces.

#### Scenario: SCEN-WWL-03 Ship cleanup deletes merged branch, prunes, archives, and attributes primary repo
- **WHEN** `tier2-ship --cleanup` ships a merged feature branch from a linked worktree
- **THEN** `tier2_ship` telemetry records `cwd` as the primary repo root so `repo` is the primary repo name rather than `*-wt-*`
- **AND** after `git worktree remove` succeeds, it re-verifies ancestry and deletes the merged branch via safe `git branch -d` (NEVER `-D`), unless `--keep-branch` is specified or the branch is the base/default branch
- **AND** it runs `git worktree prune` when any worktree or snapshot was removed, and best-effort archives matching Paseo workspaces for removed worktree/snapshot paths without failing `tier2-ship` when `paseo` is unavailable or `PIPELINE_SKIP_PASEO_ARCHIVE=1`.

### Requirement: Skip Read-Only Search and Display Commands in Review-Pass Bash Guards
`bash-guard.mjs` SHALL skip segments whose primary command (after stripping leading `VAR=val` assignments) is a read-only search or display command (`rg`, `grep`, `egrep`, `fgrep`, `ag`, `ack`, `echo`, `printf`, or `git` with subcommand `grep`, `log`, `show`, `diff`) inside `assessAiHumanAccept` and `assessSelfSignedReviewPass`.

#### Scenario: SCEN-RPA-03 Read-only search/display commands containing HUMAN_ACCEPT or PASS are not blocked
- **WHEN** `assessAiHumanAccept` or `assessSelfSignedReviewPass` inspects a command whose primary command in the segment is `rg`, `grep`, `egrep`, `fgrep`, `ag`, `ack`, `echo`, `printf`, or `git grep`/`log`/`show`/`diff` mentioning `record-review`, `HUMAN_ACCEPT`, or `--verdict PASS`
- **THEN** both guards return `null` (no false-positive block).

#### Scenario: SCEN-RPA-04 Real record-review invocations remain strictly blocked across chains and prefixes
- **WHEN** `assessAiHumanAccept` or `assessSelfSignedReviewPass` inspects a real `record-review` invocation using `HUMAN_ACCEPT` without a valid `--reason` or `--verdict PASS` from a non-reviewer session, including after `cd ... &&`, `VAR=1 node ...`, or chained after `rg ... && node pipeline-run.mjs record-review ...`
- **THEN** the matching guard still blocks with `ai_human_accept_unconfirmed` or `self_signed_review_pass`.

### Requirement: Literal `cd <dir>` Segment Tracking in `bash-guard.mjs`
`assessBashWriteEscape` in `skills/paseo-pipeline/lib/bash-guard.mjs` SHALL track literal non-variable `cd <dir>` transitions across command segments and resolve relative write/redirection targets against the active segment directory before checking `isEphemeralPath(abs, wtRoot)`, preventing false-positive `task_bash_scope_escape` on ephemeral `/tmp` operations while keeping out-of-scope and variable-`cd` writes blocked.

#### Scenario: SCEN-CIR-05 Literal cd tracking eliminates /tmp false positives without weakening guards
- **WHEN** `assessBashWriteEscape` evaluates a guarded worker command containing `cd <dir>` followed by a relative write or redirection
- **THEN** `cd /tmp/<dir> && sed -i '' 's/a/b/' localfile` resolves `localfile` inside `/tmp/<dir>` and is allowed as ephemeral
- **AND** `cd ../outside && rm file` and `cd $VAR && rm file` remain blocked under scope/worktree guards

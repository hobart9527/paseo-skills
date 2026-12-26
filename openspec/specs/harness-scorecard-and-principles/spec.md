# harness-scorecard-and-principles Specification

## Purpose

Establish a canonical harness principles & 8-dimension north-star reference along with two read-only CLI observables (`scorecard` and `proof-of-work`) that reuse existing `lib/` modules without duplicating parsers or polluting production telemetry.

**Invariants & Non-Goals:**
- Read-only reporting commands MUST never mutate repository state, `.git/` ledgers, or `~/.paseo/harness-metrics.jsonl` (except `proof-of-work --write <file>` writing only the requested output file).
- Missing metrics MUST be reported honestly as `null` / `UNVERIFIED`, never fabricated.
- Existing `lib/` modules (`hook-core.mjs`, `git.mjs`, `openspec.mjs`, `review-record.mjs`, `risk-scan.mjs`) are reused rather than reimplemented.

## Requirements

### Requirement: 8-Dimension Scorecard Metrics and Fixture Filtering
The system SHALL expose `pipeline-run.mjs scorecard` (`--days`, `--since`, `--repo`, `--telemetry`, `--cwd`, `--json`) aggregating D1–D5/D7 metrics while filtering fixture rows. When `--repo` is passed, rows SHALL filter to that repo. Cost dedup SHALL key on unique `agentId` (marking `PARTIAL` when some providers omit USD); `waveDispatch` SHALL avoid double-counting queued rows; `changeTurnAudit` SHALL include branch-deduped delegation metrics.

#### Scenario: SCEN-HSP-01 Scorecard aggregates real telemetry and filters dirty fixture rows
- **WHEN** `pipeline-run.mjs scorecard --telemetry <file> --repo <path> --days 7 --json` is executed against telemetry containing both real events (`change_start`, `change_turn_audit`, `wave_dispatch`, `tool_guard`, `provider_circuit_breaker`, `spec_amended`, `lite_high_risk`, `watchdog`, `merge_train`, `step_budget_exceeded`, `tier2_verify`) and fixture/test rows (`repo: "repo"` or temp/fixture paths), alongside `.git/paseo-reviews.jsonl` review entries
- **THEN** the JSON output reports `filteredFixtureRows` > 0, excludes fixture rows from all metric counts, reports accurate `cleanRows`, D1 counts, D2 routing/delegation/queue/lease-conflict/circuit-breaker stats, D3 review rounds/branches/R1 PASS rate/R2-R3 warm convergence rate/`HUMAN_ACCEPT` escape rate/avg rounds/`tier2_verify` duration percentiles, D4 watchdog/merge_train counts, and D5 step-budget/tool-guard stats
- **AND** the command exits 0 without modifying telemetry or repository files, and human-readable mode renders a structured Markdown table.

#### Scenario: SCEN-HSP-02 Scorecard marks missing signals honestly as null/UNVERIFIED and gates D7 LOC
- **WHEN** `pipeline-run.mjs scorecard` runs with empty or missing telemetry and review ledger files on a non-`paseo-skills` repo (and separately on a repo containing `skills/paseo-pipeline/`)
- **THEN** rates and durations without samples return `null` (rendered as `UNVERIFIED` in Markdown), `d5.tokenCostPerChange` is explicitly `null`, and `d7.productionLoc` is `null` outside `paseo-skills` while accurately counting `.mjs/.js/.ts/.sh` LOC (excluding `test/`, `dist/`, `node_modules/`) against target `7000` inside `paseo-skills`
- **AND** no synthetic placeholder counts or fabricated token costs appear anywhere in the output.

#### Scenario: SCEN-W2A1-05 Scorecard repo filter, agentId cost dedup, waveDispatch dedup, and branch delegation rate
- **WHEN** `buildScorecard` / `scorecard --repo <path>` runs against multi-repo telemetry, multi-branch sessions sharing an `agentId`, mixed USD/non-USD usage snapshots, paired `wave_dispatch` enqueue + `same_worktree_lease_admitted` admission rows, and multiple `change_turn_audit` rows per branch
- **THEN** rows from other repos are excluded under `--repo` with `repoFilter` reported; cumulative `totalCostUsd` is deduplicated by unique `agentId` and `tokenCostStatus` reports `"PARTIAL (some providers omit USD)"` when both USD and non-USD samples exist; `waveDispatch` avoids double-counting queued enqueue+admission rows while preserving `total === directLease + queuedDag + parallelReader`; and `changeTurnAudit` reports `uniqueBranches`, `delegatedBranches`, `largeUniqueBranches`, `largeDelegatedBranches`, `branchDelegationRate`, and `largeBranchDelegationRate`

### Requirement: Proof-of-Work Delivery Evidence Packet
The system SHALL expose `pipeline-run.mjs proof-of-work` supporting `[<base>]`, `--cwd`, `--write <file>`, and `--json` to assemble a concise <60s human final-review packet strictly from real Git, OpenSpec, verify receipts, `risk-scan`, and review ledger artifacts.

#### Scenario: SCEN-HSP-03 Proof-of-Work assembles complete evidence packet for a clean verified branch
- **WHEN** `pipeline-run.mjs proof-of-work <base> --cwd <repo> --json` (or Markdown with `--write <out>`) runs on a clean feature branch with an OpenSpec binding, completed `tasks.md`, traced `SCEN-*` tests, a HEAD-matching `paseo-tier2-verify.json` receipt, `risk-scan` results, and `PASS` review signoff in `.git/paseo-reviews.jsonl`
- **THEN** the output accurately includes branch/base/HEAD/commit-count/clean/binding/amendment identity, `tasks.md` done/total and `SCEN-*` to test-file mapping, verify receipt status `MATCH` with `closureRequested` and duration, live `risk-scan` classes/reasons, branch review rounds and final signoff, diff footprint grouped by top-level directory, and optional telemetry delegation/wave summary
- **AND** `--write <file>` writes the rendered Markdown packet only to `<file>` without altering any other file.

#### Scenario: SCEN-HSP-04 Proof-of-Work reports explicit gaps and warnings
- **WHEN** `pipeline-run.mjs proof-of-work <base> --cwd <repo> --json` runs on a branch that has dirty working tree changes, a missing or stale verify receipt, `reviewRequired: true` without PASS/HUMAN_ACCEPT signoff, unchecked `tasks.md` items, or UI file changes without UI verification evidence
- **THEN** `warnings` / `gaps` explicitly list each detected defect (`DIRTY_WORKTREE`, `VERIFY_MISSING`/`VERIFY_STALE`, `REVIEW_UNSATISFIED`, `INCOMPLETE_TASKS`, `UI_EVIDENCE_MISSING`)
- **AND** the command never reports a clean ready-to-ship verdict when any blocking gap exists.

### Requirement: Architecture Principles Reference and Documentation Alignment
The repository SHALL document the 4-layer industry benchmark matrix, 8-dimension north-star metrics, 8 core invariants, and burn-in roadmap, and keep entry-point docs and `SKILL.md` aligned.

#### Scenario: SCEN-HSP-05 Principles document, entry docs, and SKILL.md stay aligned
- **WHEN** `docs/architecture/harness-principles-and-north-star.md`, `docs/ARCHITECTURE.md`, `docs/adr/README.md`, and `skills/paseo-pipeline/SKILL.md` are inspected
- **THEN** the principles doc contains the 4-layer benchmark matrix, D1–D8 definitions with sources/targets/redlines, 8 core architectural principles, and Wave 1/2/3 roadmap + non-goals; `docs/ARCHITECTURE.md` links ADR-0021 and the principles doc with updated date; `docs/adr/README.md` references the principles doc; and `SKILL.md` Tools table lists both `scorecard` and `proof-of-work`
- **AND** no references to retired Tier 0–3 execution tracks are promoted as active rules.

### Requirement: Script-First Entropy GC CLI
The repository SHALL expose dry-run-by-default `pipeline-run.mjs entropy-gc [--repo <path>] [--apply] [--ttl-min <n>] [--json]` in `lib/entropy-gc.mjs` (`<= 160` LOC) that reports and (only with `--apply`) removes clean merged linked worktrees and expired detached `/tmp/paseo-review-*` snapshots without deleting branches, dirty/unmerged worktrees, or `openspec/changes/`.

#### Scenario: SCEN-W2A2-07 Entropy GC dry-run advisory and safe apply
- **WHEN** `pipeline-run.mjs entropy-gc` runs against a repo containing a clean merged linked worktree, a dirty or unmerged linked worktree, an expired detached review snapshot, and an unarchived `openspec/changes/*` directory
- **THEN** dry-run reports all candidates without mutating, and `--apply` removes only the clean merged linked worktree and expired review snapshot while sparing the dirty/unmerged worktree, branches, and `openspec/changes/*`.

### Requirement: Scorecard D2 Wave Concurrency Metrics and W2-A3 Doc Alignment
`scorecard` SHALL aggregate `wave_plan` telemetry into `d2.wavePlans` (honestly `null`/`UNVERIFIED` when empty, excluding `guidance_requested` from `total`), and `SKILL.md`, `plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` SHALL stay aligned with W2-A3.

#### Scenario: SCEN-W2A3-06 Scorecard aggregates D2 wavePlans concurrency and overload metrics honestly
- **WHEN** `buildScorecard` / `renderScorecardMarkdown` runs against telemetry containing `wave_plan` events (`verdict: "scheduled"` and `verdict: "guidance_requested"`), and separately with zero `wave_plan` events (`skills/paseo-pipeline/lib/scorecard.mjs:348,508`)
- **THEN** `guidance_requested` increments `overloadGuidedCount` only (without inflating `total`), `scheduled` increments `total` plus `multiTaskWaves`, `concurrentWaves`, and `singleWriterOverloadCount`, `parallelWaveRate` equals `pct(concurrentWaves, total)` (or `null` / `UNVERIFIED` when `total === 0`), and Markdown renders the `wave concurrency (parallel / overload)` row

#### Scenario: SCEN-W2A3-08 SKILL.md, OVERVIEW.md, and principles doc aligned with W2-A3
- **WHEN** `skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` are inspected
- **THEN** `SKILL.md` documents `change_start(..., continuous: true)`, `wave_dispatch` `yield_turn` + `singleWriterReason` + Wave DAG planning, and `detached: true, subscribe: true` for multi-round sub-orchestrators (plus checking `list_agent_subscriptions` on intermediate `idle`)
- **AND** `plugin/OVERVIEW.md` reflects `continuous`, `yield_turn`, `singleWriterReason`, `wave_plan`, `auto_ship_local_and_continue`, and tail-scoped `STOP_SIGNAL_RE` + uncommitted dirty edits; and `harness-principles-and-north-star.md` lists `parallelWaveRate` and `singleWriterOverloadCount` under D2 and notes the W2-A3 closure

### Requirement: Closure `PASS` `proofOfWorkCommand` Surfacing
`tier2-verify.mjs` SHALL emit `proofOfWorkCommand` in both the JSON report and human stdout (`NEXT: <cmd>`) when `verdict === 'PASS' && !workingTreeMode && closureRequested`, without altering the `nextActions` array.

#### Scenario: SCEN-W2A4-04 `tier2-verify` surfaces `proofOfWorkCommand` on closure PASS only
- **WHEN** `tier2-verify --auto-verify --closure` finishes with `verdict === 'PASS'` on a clean committed zero-review branch, versus `--working-tree` mode or when closure is not requested (`skills/paseo-pipeline/tier2-verify.mjs:496`)
- **THEN** the closure `PASS` JSON report contains `proofOfWorkCommand` and stdout prints `NEXT: node "$PIPELINE_HOME/pipeline-run.mjs" proof-of-work <base>` with `nextActions` left unchanged, while `--working-tree` and non-closure runs omit `proofOfWorkCommand`

### Requirement: Default Current-Repo Telemetry Scoping and Production LOC Budget
`buildScorecard` SHALL scope telemetry to the current git repository by default when executed inside a git repository, remain global (`repoFilter: null`) outside a git repository or when `allRepos: true` / `--all-repos` is supplied, and display `filteredOtherRepoRows` and `(all-repos)` in Markdown output. Total production LOC in `skills/paseo-pipeline/` (`d7.productionLoc`) MUST remain `<= 13,338` (the `c7f0c63` baseline).

#### Scenario: SCEN-DAG-07 Scorecard default current-repo scoping, --all-repos, and LOC budget
- **WHEN** `buildScorecard` / `pipeline-run.mjs scorecard` runs inside a git repository with multi-repo telemetry (with and without `--all-repos`), outside a git repository, and against `paseo-skills`
- **THEN** inside a git repo without `--all-repos` it filters out other-repo rows and reports `repoFilter` matching the repo root; with `--all-repos` or outside a git repo it sets `repoFilter: null` and renders `(all-repos)` and `filteredOtherRepo=`; and `d7.productionLoc` stays `<= 13,338`

### Requirement: Calibrated Scorecard v2 Metrics and Zero-Side-Effect CLI Telemetry
`scorecard.mjs` SHALL keep all legacy JSON keys while adding calibrated D2 concurrency, D3 warm reuse/incremental verify/`recent48h`, D4 `tier2_ship`/`leaseDiffViolations`/`unarchivedChanges`, D5 `cacheHitRate`, D6 `proofOfWorkRuns`/`powCoverageRate`, and D7 `milestoneLoc`/`featureActivation`/`zeroCallFeatures`. CLI entrypoints SHALL emit minimal telemetry via `emitTelemetry` while pure builders stay side-effect free and honor `PIPELINE_TELEMETRY=0`.

#### Scenario: SCEN-HPS-04 Scorecard v2 computes calibrated D2-D7 metrics with legacy compatibility
- **WHEN** `buildScorecard` and `renderScorecardMarkdown` evaluate telemetry and review ledger fixtures spanning overlapping leases, warm R2+ reviews, incremental verifies, `tier2_ship`, `lease_diff_violation`, both token/cache conventions, and `proof_of_work` events
- **THEN** all calibrated fields report exact values (`d2.concurrency`, `d3.reviews.warmReuseRate`, `d3.tier2Verify.incrementalVerifyRatio`, `d3.recent48h`, `d4.tier2Ship`, `d4.leaseDiffViolations`, `d4.unarchivedChanges`, `d5.cacheHitRate`, `d6.proofOfWorkRuns`, `d6.powCoverageRate`, `d7.milestoneLoc`, `d7.featureActivation`, `d7.zeroCallFeatures`) while legacy keys (`d4.mergeTrain`, `d6.humanReviewSec`, `d7.targetLoc`, D5 USD/context keys) stay intact

#### Scenario: SCEN-HPS-05 CLI entrypoints emit telemetry while pure builders and opt-out emit zero rows
- **WHEN** `runTier2Ship`, `runPlanWave`, `runEntropyGc`, and `runProofOfWork` execute with an isolated `PIPELINE_TELEMETRY_FILE`
- **THEN** each emits its corresponding event (`tier2_ship`, `plan_wave`, `entropy_gc`, `proof_of_work`); pure builders (`buildProofOfWork`, `compileWavePlan`, `runEntropyGcData`) and calls with `PIPELINE_TELEMETRY=0` emit zero telemetry rows

### Requirement: Baseline Snapshot & Ephemeral Scratch Cleanup in `entropy-gc`
`entropy-gc` SHALL recognize both `/paseo-review-` and `/paseo-baseline-` detached temp snapshots, safely remove verified untracked ephemeral scratch files on clean-merged worktrees in `--apply` mode prior to `git worktree remove`, and best-effort archive removed Paseo workspaces.

#### Scenario: SCEN-WWL-04 Entropy GC baseline snapshots, scratch cleanup, and safe refusal
- **WHEN** `entropy-gc` runs against a repository with detached temp snapshots and linked worktrees
- **THEN** both `/paseo-review-` and `/paseo-baseline-` temp snapshots are detected as snapshot candidates
- **AND** merged linked worktrees whose `filterDirtyPorcelain` reports zero `realDirtyLines` (only verified ephemeral scratch files such as `handoff-progress.md` / `.DS_Store`) have only those scratch files unlinked in `--apply` mode before `git worktree remove` (never `--force`) and recorded in `cleanedScratchFiles`
- **AND** real-dirty or unmerged worktrees are never modified or removed, and removed paths trigger best-effort Paseo workspace archiving respecting `PIPELINE_SKIP_PASEO_ARCHIVE=1`.

### Requirement: Legacy Linked-Worktree Repo Folding in Scorecard
`scorecard`'s `matchesRepoFilter` SHALL fold historical linked-worktree repo basenames (`<repo>-wt-*` and `<repo>-fix-*`) under primary repository `<repo>` without matching unrelated prefixes.

#### Scenario: SCEN-WWL-05 Scorecard legacy worktree repo filter folding
- **WHEN** `scorecard` filters telemetry rows for repository `<repo>`
- **THEN** rows with `repo` equal to `<repo>-wt-<slug>` or `<repo>-fix-<slug>` match `<repo>`
- **AND** unrelated repository names sharing a prefix (e.g. `<repo>-other`, `<repo>2`, `other-<repo>-wt-x`) MUST be excluded.

### Requirement: Doc Alignment, Zero New Server TS Files, and D7 LOC Ceiling
Documentation (`SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`) SHALL reflect isolated `paseo-recon-*` recon snapshots, dirty-worktree zero-dirty audit, upgraded `isSafeReadOnlyShellCommand`, and `bash-guard.mjs` `cd` tracking with valid links and all prior doc invariants intact, without modifying `docs/ARCHITECTURE.md`, adding `.ts` files under `plugin/server/`, or exceeding D7 `productionLoc <= 13312`.

#### Scenario: SCEN-CIR-06 Docs aligned, zero new server TS files, and D7 productionLoc within budget
- **WHEN** documentation, server TypeScript inventory, and `scorecard --days 7 --json` are verified on `feat/chanpin-isolated-recon`
- **THEN** all links in `SKILL.md`, `OVERVIEW.md`, and `harness-principles-and-north-star.md` resolve, all existing doc-alignment assertions and `marks missing signals UNVERIFIED` remain preserved, `docs/ARCHITECTURE.md` is untouched, zero new `.ts` files exist under `skills/paseo-pipeline/plugin/server/`, and `d7.productionLoc <= 13312`

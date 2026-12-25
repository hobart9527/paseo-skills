## MODIFIED Requirements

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

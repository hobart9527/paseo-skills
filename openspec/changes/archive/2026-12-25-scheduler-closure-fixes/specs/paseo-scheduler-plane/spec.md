## MODIFIED Requirements

### Requirement: Warm Reviewer Reuse & Tier 2-Lite Placeholder-Free Briefs
The review plane SHALL persist structured `BLOCKED` findings from inline lines and severity headings (e.g. `## P1 Blockers`), persist `findingsReportSummary` independently of `result`, warm-reuse healthy `anchasi` sessions on R2/R3 with delta diffs, populate `Tier 2-Lite` briefs without `<R1..R5>` placeholders, and forward the source worktree's `paseo-change-binding.json` through `brief.mjs --snapshot`.

#### Scenario: SCEN-GPS-03 Warm delta recheck and placeholder-free Tier 2-Lite briefs
- **WHEN** a branch receives a `BLOCKED` review at `R1` and re-invokes `slice_review` at `R2`, OR runs `brief.mjs tier2-review` on a `Tier 2-Lite` (`mode: "none"`) branch
- **THEN** `R2` sends only `priorFindings` plus `prevSha..HEAD` diff to the reused `anchasi` agent (or cold-start replacement with identical delta constraints) with `reviewerReused` and `reviewRound` recorded, and `Tier 2-Lite` briefs contain zero unfilled `<R1..R5>`/`<evidence per R;...>`/`<files / functions>` placeholder tokens

#### Scenario: SCEN-GPS-05 Section-heading findings, persistent summary fallback, and snapshot binding passthrough
- **WHEN** a `BLOCKED` reviewer report lists findings under `## P1 Blockers` without repeating `P1` on each list line, `consumeReviewAgentId` clears `result`, and R2 runs `slice_review`; OR `brief.mjs tier2-review --snapshot` compiles a brief for a `Tier 2-Lite` worktree
- **THEN** `parseReviewFindingsText` extracts each item with inherited severity `P1` (resetting on unrelated headings like `## Baseline` or switching on `## P2 Advisories`), `findingsReportSummary` stays populated after `consumeReviewAgentId` and feeds R2 `priorFindingsText` when structured findings are absent, and `brief.mjs --snapshot` preserves the source worktree's `binding.reason` and `strictTdd`
- **AND** fenced code blocks and unrelated heading bullets MUST NOT be misparsed as P0/P1 blockers

### Requirement: DAG Task Queue & Backpressure in `wave_dispatch`
`wave_dispatch` SHALL support single/batch DAG writer tasks with backpressure queuing, preserve bare-directory rejection while allowing constrained module globs (rejecting overly broad top-level globs), and support parallel read-only `role: "chanpin"` recon tasks without writer slots or write guards. `toolReminder`, `Auto-continue`, and `change_turn_audit.delegated` SHALL reflect ADR-0021 routing.

#### Scenario: SCEN-GPS-02 Backpressure queuing and dependency draining
- **WHEN** `wave_dispatch` receives tasks exceeding `maxConcurrentWriters` or tasks declaring `dependsOn` prerequisites
- **THEN** tasks beyond the writer cap or with unsatisfied dependencies enter `queued` state with `queueWaitMs` tracking rather than returning a hard `concurrency-cap` error; as active leases complete, the scheduler automatically dispatches the next ready tasks and emits a single wave-complete wakeup once all queued and active tasks finish

#### Scenario: SCEN-GPS-06 Constrained globs, parallel read-only chanpin dispatch, and ADR-0021 delegation cues
- **WHEN** `wave_dispatch` receives a constrained module glob (e.g. `src/components/modal/*`), an overly broad glob (e.g. `**` or `src/**`), or a batch of `role: "chanpin"` tasks without `scope`; OR `auditMainSessionTurn` audits a turn on a feature branch
- **THEN** constrained module globs are admitted while overly broad globs and bare directories remain rejected; `chanpin` tasks run concurrently with `access: "reader"` without consuming writer slots, registering leases, or writing write-guard files, and wake the parent once the batch finishes; `change_turn_audit` emits `delegated` and `Auto-continue` / `toolReminder` guide `>=2` ready tasks or `>=4` source files toward `wave_dispatch`
- **AND** `chanpin` tasks MUST NEVER trigger `auditLeaseTurn` write-escape audits or acquire writer privileges

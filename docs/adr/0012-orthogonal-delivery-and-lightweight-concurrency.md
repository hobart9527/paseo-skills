# ADR-0012: Orthogonal Delivery Rigor, Diff-Radius Calibration & Lightweight Concurrency

- **Status:** Accepted (refines [ADR-0005](0005-harness-telemetry-and-self-pruning.md), [ADR-0007](0007-change-entropy-tier3-roi-and-anti-thrashing.md), [ADR-0010](0010-deterministic-supervisor-oracle-fidelity-and-signal-calibration.md), and [ADR-0011](0011-continuous-supervisor-cache-first-briefs-and-pretool-boundaries.md)); fanout & default mutation partially superseded by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md)
- **Date:** 2026-12-12
- **Context:** 30-day live telemetry (`1,183` events) and 5D scorecards across `approval-hub`, `homework-tracker`, and `clawlink` exposed four systemic mismatches: (1) static file-size (`large_file >= 800`) and test-count (`test_blast > 5`) Tier 1 gates became the #1 friction source on monolith repos while penalizing test coverage; (2) unlabeled Tier 2 `anchasi` dispatches bypassed the `1+1` cap (6 reviewers in 3h) and lacked rapid-failure failover; (3) fast Red-Proof & micro-mutation had `<5%` adoption with `41.7%` mean mutation kill rate; and (4) coupling concurrency to heavy Tier 3 OpenSpec ceremony resulted in `0` Tier 3 runs post-ADR-0011 while high-ROI 2-track waves (`clawlink`) and multi-worktree work (`approval-hub`) ran outside the harness.

## Decision

1. **Diff-Radius Tier 1 Calibration & Monolith Precision (`lib/tier-gate.mjs`, `lib/risk-scan.mjs`, `lib/telemetry.mjs`):**
   - Widen `large_file` surgical tolerance to `<=40` lines/Edit and `<=80` cumulative lines across Tier 1 edits (and Bash Stop diffs), keeping full `Write` and `>80`-line edits gated.
   - Retire `test_blast` hard asks/blocks (tests remain uncounted; assertion weakening stays blocked by `risk-scan` `testMutations`).
   - Downgrade small (`<=20` lines) presentation/logging-only diffs on `money`/`persistence` paths without hunk hits to `advisoryHits`, keeping `auth`/`concurrency`/`external-write` and behavioral diffs hard.
   - Separate `SAFETY_INVARIANT_RULES` from `PRUNABLE_HEURISTIC_RULES` in telemetry so 0-hit permanent safety locks are not flagged as dead heuristics.
2. **Unlabeled `1+1` Review Cap, Failover & Quiet Read-Only `git -C` (`hooks/tool-guard-hook.mjs`):**
   - Enforce a 2-hour per-`(worktree, branch, phase)` `1+1` cap on fresh `anchasi` dispatches (`review_budget_exceeded`), excluding rapid `<90s` backend crash retries and emitting `anchasi_failover` advisories when `>=2` rapid failures occur in 15m.
   - Stop emitting `worktree_cd_primary` on strictly read-only `git -C <primary>` commands.
3. **Default Fast Red-Proof & Cross-Worktree Conflict Radar (`tier2-verify.mjs`, `lib/git.mjs`, `pipeline-run.mjs radar`):**
   - Enable `GIT_INDEX_FILE` shadow Red-Proof by default on committed `tier2-verify` runs (opt out via `--no-red-proof`), keeping risk-triggered 4-mutant micro-mutation enabled (`--no-mutate` opt-out).
   - Add `detectWorktreeOverlaps` (`pipeline-run.mjs radar` + `tier2-verify` `ADVISORY_WORKTREE_OVERLAP`) to surface sibling worktree file collisions before merge.
4. **Orthogonal Net-ROI Concurrency & Zero-Spec Fanout (`lib/schedule.mjs`, `freeze-check.mjs`, `lib/fanout.mjs`, `lib/executor.mjs`, `pipeline-run.mjs fanout`):**
   - Add `assessConcurrency` factoring fixed + per-task orchestration overhead (`netSpeedup`), scope disjointness, and a `contextHygiene` override (`>=400` diff lines or `totalWeight >= 7.5`) so 2-track high-value slices (`>=30m` serial, `netSpeedup >= 1.35`) qualify cleanly while micro-task splits are rejected.
   - Add `pipeline-run.mjs fanout <manifest.json> [--eval|--dry-run]` compiling bounded technical or post-review repair slices onto an isolated `integration/<name>` branch (`fanout: true`, never mutating `main`) and delegating directly to the single shared `lib/executor.mjs` supervisor.

## 5-Question Fitness Assessment

1. **Single Source:** Concurrency ROI lives once in `lib/schedule.mjs`; worktree overlap lives once in `lib/git.mjs`; `fanout` reuses `lib/executor.mjs` + `tier2-verify.mjs` with zero duplicate engine.
2. **Enable Before Deny:** Default Red-Proof, `radar`, `fanout --eval`, `anchasi_failover`, and read-only `git -C` quiet pass resolve friction proactively.
3. **Cross-Tier Symmetry:** `1+1` review budgets, fast Red-Proof, overlap radar, and `paseo-task-guard.json` apply across Tier 2, `fanout`, and Tier 3.
4. **Measurable & Prunable:** Emits `fanout_eval`, `fanout_run`, `worktree_overlap`, `review_budget_exceeded`, and `anchasi_failover` telemetry while pruning `test_blast`.
5. **Runtime, Cache & Attention Cost:** Keeps hooks O(1) with `node:*`-only top-level imports, removes read-only `git -C` mid-turn injections, and keeps `CLAUDE.md` minimal.

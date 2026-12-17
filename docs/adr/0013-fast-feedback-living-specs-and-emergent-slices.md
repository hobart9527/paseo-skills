# ADR-0013: Fast Feedback Loops, Living Specs & Emergent Slice Delivery

- **Status:** Accepted
- **Date:** 2026-12-14
- **Drivers:** Empirical audit of 47 sessions and 601 telemetry events (Dec 10–14) revealed four systemic bottlenecks: (1) busy-wait vs. Stop-hook livelock + `Monitor` false denials; (2) `tier2-verify` p90 spiking to 552s because micro-mutation ran full test suites and incremental discovery fell back to full `npm test`; (3) 8KB `Read` compaction triggering 90.5% immediate re-reads and 167K auto-compaction hitting before the 200K Session Reset target; (4) zero adoption of static-DAG `execute`/`fanout` during emergent multi-slice work alongside 56 sibling `worktree_overlap` hits and 25 unarchived `openspec/changes/` directories.

## Decision

1. **Targeted Wait Guard & Async Callback Yield:**
   - Narrow `busy_wait_polling` (extracted to [`lib/bash-guard.mjs`](../../skills/paseo-pipeline/lib/bash-guard.mjs)) to deny Paseo/child-agent polling loops and bare idle `sleep >= 15`, while allowing legitimate non-Paseo local watches (`Monitor`, `gh run`, `/tmp/*.log`, localhost readiness).
   - [`tier-stop-hook.mjs`](../../skills/paseo-pipeline/hooks/tier-stop-hook.mjs) reads `~/.paseo/finish-subscriptions.json` via [`lib/hook-core.mjs`](../../skills/paseo-pipeline/lib/hook-core.mjs) and yields cleanly whenever active child subscriptions await async completion callbacks.

2. **Fast Oracle & Layered Incremental Verification:**
   - [`lib/oracle-check.mjs`](../../skills/paseo-pipeline/lib/oracle-check.mjs) never executes broad full-suite commands inside `runMicroMutation` (30s per-mutant cap; skips as `broad_suite_only` when no narrow test exists) and synthesizes narrow changed-test commands for `runRedProof`.
   - [`lib/verify-runner.mjs`](../../skills/paseo-pipeline/lib/verify-runner.mjs) preserves `package.json` `scripts.test` env prefixes and runner flags (`--import tsx`) and adds 1-hop reverse-import test discovery.
   - [`tier2-verify.mjs`](../../skills/paseo-pipeline/tier2-verify.mjs) caches PASS receipts by Git tree hash (`HEAD^{tree}`) in addition to commit SHA.

3. **Context Hygiene Calibration:**
   - Stop compacting normal source `Read` responses at 8KB (`PostToolUse` matcher narrowed to `Bash`; `Read` fallback threshold raised to 48KB in [`tool-output-hook.mjs`](../../skills/paseo-pipeline/hooks/tool-output-hook.mjs)).
   - Lower Session Reset watermark to `~130K` tokens (before Claude Code's `~167K` auto-compaction wall) with a one-shot non-blocking `UserPromptSubmit` advisory in [`tier-reminder-hook.mjs`](../../skills/paseo-pipeline/hooks/tier-reminder-hook.mjs).

4. **Repo-Native `.paseo/harness.json` & SDD Living-Spec Auto-Archive:**
   - Optional repo manifest ([`lib/harness-config.mjs`](../../skills/paseo-pipeline/lib/harness-config.mjs)) declares `verify.fast`, `verify.domains`, `verify.invariants`, `verify.full`, `riskPaths`, and `worktree.hydrate` — eliminating heuristic guessing and enforcing fast (<5s) cross-slice invariant suites on every `tier2-verify`.
   - `tier2-merge`, `tier2-ship`, `cp2-merge`, and `/ship` automatically run `openspec archive <change> -y` after landing on `<base>` (opt-out `--no-archive`) so `openspec/specs/` remains the live single source of truth.
   - Delivery-anchored `1+1` review budget ([`lib/review-budget.mjs`](../../skills/paseo-pipeline/lib/review-budget.mjs)) resets when `merge-base` advances or a prior `PASS`/`HUMAN_ACCEPT` lands.

5. **Emergent Slice Primitives & Hook Modularization:**
   - Add single-action `pipeline-run.mjs dispatch-slice` (pre-dispatch `radar` overlap block + warm worktree + `paseo-task-guard.json` + 3-layer JIT brief + Paseo workspace/`createAgentPayload` for `mcp__paseo__create_agent` with `notifyOnFinish: true`, with `--cli` opt-in for scripted `paseo wait` callers) and `land-slice` (Merge-on-Green + optional cleanup) via [`lib/slice-dispatch.mjs`](../../skills/paseo-pipeline/lib/slice-dispatch.mjs).
   - Extract Bash guards and review-budget accounting out of [`tool-guard-hook.mjs`](../../skills/paseo-pipeline/hooks/tool-guard-hook.mjs) to keep the hook thin and maintainable.

## Consequences

- **Positive:** Eliminates wait/stop livelocks, slashes `tier2-verify` inner-loop latency by an order of magnitude, removes 90.5% `Read` re-read churn, keeps `openspec/specs/` continuously synchronized, and gives emergent multi-slice work a Golden Path faster than ad-hoc `create_agent`.
- **Trade-off:** Repos without `.paseo/harness.json` fall back to 1-hop import discovery and package defaults; `runMicroMutation` skips rather than running full suites when no narrow test exists (reported transparently as `broad_suite_only`).

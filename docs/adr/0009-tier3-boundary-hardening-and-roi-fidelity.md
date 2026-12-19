# ADR-0009: Tier 3 Boundary Hardening, ROI Fidelity & Acceptance Deduplication

- **Status:** Accepted (landed across `hooks/{tool-guard-hook,tier-write-hook}.mjs`, `merge-task.mjs`, `freeze-check.mjs`, `acceptance-run.mjs`, `pipeline-run.mjs`, `brief.mjs`, `worker-check.mjs`, `lib/{review-record,roles,schedule,verify-policy,telemetry}.mjs`, `SKILL.md`, and `~/.claude/CLAUDE.md`); Tier 3 gates partially superseded by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md)
- **Date:** 2026-12-04
- **Scope:** Cross-tier review boundary, orchestrator write isolation, cache hygiene, Tier 3 ROI/entropy routing, `static_check` oracle floor, `acceptance-run` deduplication, `1+1` hard budget enforcement

## Context

Forensic review of Tier 3 session `7f700a47` (`add-prep-studio-phase1`, 6 tasks → 22 agents, 2,228 turns, 5 compactions, `$304.44` Claude + 7 Codex reviewers, `1.15x` initial speedup) exposed structural gaps between SDD/Enabling Harness intent and runtime mechanics:
1. **Cross-layer review collision:** Global `CLAUDE.md` required an independent reviewer on risky edits without scoping out Tier 3, causing the coordinator to dispatch 6 per-task `anchasi` reviews and a `gaogong` worker to spawn a nested `anchasi` (`2c2ea7ff`).
2. **Control-plane authorship escape:** Coordinators directly edited worktree code and signed commits with `Pipeline-Role: gaogong`; `merge-task.mjs` never checked `Pipeline-Author !== caller $PASEO_AGENT_ID`, and `tier-write-hook.mjs` ignored cross-worktree product edits.
3. **Self-inflicted cache busting & busy-wait polling:** `pipeline-run.mjs merge` required `cd` into the `integration` worktree, trapping the coordinator in `worktree_cd_primary` mid-turn injections (`36×`) and `73×` `sleep`/`pgrep` polling loops.
4. **Negative-ROI & oversized admission:** `freeze-check.mjs` bypassed `weightedSpeedup` whenever `maxWidth >= 3` (admitting a `1→3→1→1` `1.56x` graph) and let a 6-capability / 46-scope / 92-scenario super-package pass unblocked with 4KB JIT truncation and no project-level `static_check`.
5. **Sequential acceptance waste & 3rd-round reviews:** `acceptance-run.mjs` re-executed identical commands 92 times per run (`~96s`), and `record-review` allowed a 3rd FINAL round instead of enforcing `1+1`.

## Decision

1. **Tier-Scoped Risk Review & Nested Dispatch Block:** Scope global `Risk code check` to Tier 1/Tier 2; prohibit per-task and worker-spawned reviewers in `SKILL.md` / `templates/worker.md` and deny them in `tool-guard-hook.mjs` (`worker_nested_dispatch`, `tier3_per_task_review`).
2. **Orchestrator Write Isolation:** Reject `Pipeline-Author === $PASEO_AGENT_ID` in `merge-task.mjs` (`exit 31` `orchestrator_self_author`); deny cross-worktree and top-level `integration` product edits in `tier-write-hook.mjs` (`cross_worktree_product_edit`, `orchestrator_integration_edit`).
3. **Auto-Targeted Merge, Cache Hygiene & Anti-Polling:** Make `pipeline-run.mjs merge` and `acceptance run` auto-target `integration/<change>` from primary checkout; rate-limit read-only `worktree_cd_primary` per `(session_id, wtRoot)` (ADR-0008); deny `sleep`/`pgrep` busy-wait loops (`busy_wait_polling`).
4. **True ROI & Entropy Gates:** Require `weightedSpeedup >= MIN_WIDE_SPEEDUP` (`1.6`) even at `maxWidth >= 3`; block severe entropy (`>=4` capabilities, `>24` source scopes, or `>40` scenarios) as `UNDECIDED_HARD_DECISION ENTROPY_SPLIT`; flag oversized tasks (`>10` SCENs/scopes) and missing Stage 0/1 `baseline-facts.md`.
5. **Oracle & Throughput Upgrades:** Raise `brief.mjs` JIT budget to `14KB` with explicit truncation notices; add optional `static_check` in `openspec/config.yaml` shared by `worker-check` and `merge-task`; deduplicate identical `Verify` commands in `acceptance-run.mjs`; enforce `1+1` bounds in `lib/review-record.mjs`; add `prepare-integration`, safe symlink `hydrateWorktree`, `--help`, and refine `recommendedWorkerRole` to high-risk classes.

## Consequences & Verification

- Eliminates per-task/nested reviewer multiplication, orchestrator self-authorship, `worktree_cd_primary` cache busts, busy-wait loops, and `~16×` duplicate acceptance execution while surfacing missing Stage 0/1 authoring and oversized packages early.
- Verified via `test/tier3-hardening.test.mjs`, full `test/run-all.sh`, `install.sh --check`, `profiles-check.mjs`, and `benchmarks/pipeline/cross-tier-sandbox.mjs`.

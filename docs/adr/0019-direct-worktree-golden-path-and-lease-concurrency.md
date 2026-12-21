# ADR-0019: Direct-Worktree Golden Path, Living Amendments & File-Lease Concurrency

- **Status:** Accepted
- **Date:** 2026-12-21
- **Amends:** [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md), [ADR-0016](0016-tier2-progressive-sdd-ladder-and-plugin-closure.md), [ADR-0018](0018-sdd-separation-of-powers-and-immutable-red-oracle.md)

## Context

Empirical telemetry across 2026-12-19–21 (2,999 events, $1,069 on one repo) and session `c03b687d` (37.4h, 95 `slice_dispatch` calls, 8 worktrees for a 1-file preview permission bug, 3 conflicting parallel review-fix slices, 5 worktrees for one UX change) showed severe regression compared to pre-Dec-19 baselines:

- First-pass review `PASS` fell from **75.5%** to **28.4%** (**20.2%** post-ADR-0018).
- `HUMAN_ACCEPT` overrides rose from **12.0%** to **33.7%** (**47.9%** post-ADR-0018).
- `tool_guard` denies jumped 12.4× (`ai_human_accept_unconfirmed`: 112, `orchestrator_direct_code_edit`: 87).
- Phase 1 strict `ERR_TASK_WIDE`/`ERR_MONOLITH_BUNDLE` triggered **44 overrides in 28 minutes**.

**Root cause:** Heavy delivery-boundary ceremony (`slice/*` branches, Merge Train, frozen `specHash`, mandatory `ceshi` Red-first lock, blanket single-writer-per-worktree lock) was pushed inside the inner coding loop, coupling logical task splitting 1:1 with physical worktree creation.

## Decision

1. **One 5-Step Golden Path (Enabling Inner Loop, Strict Outer Gate):**
   `Align (outcome contract)` → `Build (single feat/* worktree)` → `Verify & Evolve (real UI/E2E or behavioral test, in-place fixes)` → `Gate (feat/* -> main: full verify --closure + RSS/timeout watchdog + risk-scan + risk-triggered heterogeneous anchasi)` → `Ship & Reset (ff-only merge, archive, close Change)`.
2. **4-Way Mid-Change Evolution Protocol (Living SDD):**
   - **Implementation / review defect:** Stay on current Change & `feat/*`; fix in place (never split review-fix into parallel slices).
   - **Same-target contract adjustment (`<=2`):** Use `amend-change --reason "<text>"` to append `## Amendments`, refresh `specHash`, and record `spec_amended` telemetry (audited together at the outer gate).
   - **Blocking unrelated infrastructure/tool bug:** Branch a fast single-writer `fix/<slug>` off `main` (no heavy OpenSpec), merge to `main`, then merge `main` back into `feat/*`.
   - **New requirement / post-merge rework / `>2` substantial amendments:** Ship the current minimal closed loop, reset session, and start a new Change.
3. **Decouple Logical Concurrency from Worktree Isolation (3-Tier Scaling):**
   - **Small (`<=5` files / bugfix / review-fix):** 1 Change = 1 `feat/*` worktree = 1 continuous writer. Zero `slice/*`, zero Merge Train.
   - **Medium (`6–15` files):** 1 Change = 1 `feat/*` worktree with sequential **Phases** (commit checkpoints) and optional **same-worktree Wave** concurrency using disjoint `writeScope` **file leases** (leased concurrent writers MUST NOT run `git commit/reset/checkout`; parent integrates & commits once).
   - **Large (`>15` files):** Split vertically into 2–3 user-visible sequential Changes instead of one horizontal-waterfall Change.
   - Separate `slice/*` worktrees remain **opt-in** only for mutually exclusive environments (conflicting builds/ports/DBs or detached review snapshots).
4. **Opt-In Separation of Powers (`--strict-tdd`) & Soft Sizing:**
   - ADR-0018 mandatory `ceshi` Red-first (`RED_ORACLE_REQUIRED`) and `orchestrator_direct_code_edit` lock are now **opt-in** via `bind-change --strict-tdd` / `strict_tdd: true` (recommended for deterministic backend/money/protocol invariants, off by default for UI/UX). Locked `immutableTests` remain protected whenever present.
   - `contract-check` downgrades `ERR_TASK_WIDE` and `ERR_MONOLITH_BUNDLE` to advisories; Tier 1 hard-fails (`ERR_DIR_SCOPE`, `ERR_PSEUDO_CLOSURE_TASK`, `ERR_EMPTY_BASELINE_FACTS`, `ERR_IMMUTABLE_TEST_IN_SCOPE`, duplicate/unclaimed/undeclared `SCEN-*`) remain enforced.

## Consequences

- **Positive:** Eliminates 1:1 Agent-to-Worktree explosion, 8-round `gongbu <-> ceshi` UI ping-pong, and conflicting parallel review-fix slices while keeping the `feat -> main` outer gate uncompromised (full verify + RSS kill + `risk-scan` + `anchasi` + human-exclusive `HUMAN_ACCEPT`).
- **Trade-off:** Same-worktree concurrent writers require explicit non-overlapping `writeScope` leases (fail-closed if omitted or overlapping) and defer commits to the parent coordinator.
- **Kill/Review Criteria:** Re-evaluate on 1–2 weeks of real telemetry: target single-Change worktree count `= 1`, first-pass review `PASS >= 65%`, `HUMAN_ACCEPT < 15%`.

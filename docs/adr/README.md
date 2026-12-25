# Harness Architecture Decision Records (ADRs)

> **Authority boundary:** Live execution rules live exclusively in `~/.claude/CLAUDE.md` (global rules, Stop points, Tiers, Review scope/budget) and `skills/paseo-pipeline/SKILL.md` (Single Micro-Slice Track). ADRs in this directory record **why** the harness is shaped this way, what alternatives were rejected, and how future iterations evolve. ADRs are **never** injected into runtime prompts (zero context-token tax).

## North-Star Architecture

See [`docs/architecture/harness-principles-and-north-star.md`](../architecture/harness-principles-and-north-star.md) for the 4-layer industry benchmark synthesis, 8-dimension north-star scorecard (D1–D8), 8 enduring architectural principles, and Wave 1–3 burn-in roadmap.

**Enabling Harness Formula:**
`Single Source of Truth` + `Shared Execution Core` + `Lean Single Contract (paseo-tier2)` + `Warm Worktree & JIT Context` + `Self-Healing ACI & Lean Telemetry`.

```mermaid
flowchart TB
  subgraph L1["Layer 1: Single Source of Truth"]
    CLAUDE["~/.claude/CLAUDE.md + SKILL.md (runtime rules)"]
    ROLES["plugin/server/{roles,policy}.json (canonical roles & policy SSOT)"]
  end

  subgraph L2["Layer 2: 7 Closed Delivery Domains"]
    CORE["Contract/SDD | Concurrency & Leases | 4-Way Evolution | Verify & Watchdog | Risk/Review Gate | Ship & Cleanup | Telemetry & Failover"]
  end

  subgraph L3["Layer 3: Plugin Control Plane, CLI Facade & 2 Hard Safety Hooks"]
    PLUGIN["paseo-pipeline-control (wave_dispatch / slice_review / wave_status / slice_dispatch / slice_land)"]
    CLI["pipeline-run.mjs (bind-change / amend-change / quick-fix / tier2-verify / tier2-ship / brief)"]
    HOOKS["tool-guard-hook (PreToolUse + per-agent lease slots) + tool-output-hook (PostToolUse)"]
  end

  subgraph L4["Layer 4: Direct-Worktree 5-Step Golden Path (ADR-0019)"]
    TIERS["Align → Build (1 feat/* + Phases + File-Lease Wave) → Verify & Evolve (4-way) → Gate (--closure + anchasi) → Ship & Reset"]
  end

  L1 --> L2 --> L3 --> L4
```

## Decision Index

| ID | Title | Status | Target / Baseline |
|---|---|---|---|
| [ADR-0001](0001-single-source-and-shared-core.md) | Single Source of Truth, Shared Execution Core & Unified CLI Facade | Amended by ADR-0015 | Core SSOT kept; legacy compatibility & CLI-only host ban amended by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md) |
| [ADR-0002](0002-progressive-contract-and-recon-routing.md) | Recon-First Tier Routing & Progressive Unified OpenSpec Contract | Partially Superseded | Recon-first & risk-as-checkpoint kept; Tier 3 routing retired by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md) |
| [ADR-0003](0003-bounded-sdd-review-and-oracle-fidelity.md) | Bounded SDD Review (1+1 Budget), Oracle Fidelity & Caveat Guard | Partially Superseded | 1+1 review & `risk-scan` kept; Tier 1 Stop sentinel & `acceptance-run` retired by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md) |
| [ADR-0004](0004-enabling-harness-environment-and-context.md) | Enabling Harness: Warm Worktrees, JIT Context & Self-Healing ACI | Accepted | Active (`hydrate`, JIT `brief.mjs`, O(1) `tool-guard`) |
| [ADR-0005](0005-harness-telemetry-and-self-pruning.md) | Lightweight Local Telemetry & 30-Day Self-Pruning Governance | Amended by ADR-0015 | Lean JSONL writer in `lib/hook-core.mjs`; heavy `report` CLI retired |
| [ADR-0006](0006-contract-authoring-isolation-and-single-source.md) | Contract Authoring Isolation, Single-Source Verification & Unified Review | Partially Superseded | `prepare-author`, `baseline-facts.md`, unified `anchasi` kept; Tier 3 `acceptance` retired |
| [ADR-0007](0007-change-entropy-tier3-roi-and-anti-thrashing.md) | Change Entropy Budget, Tier 3 ROI Routing & Anti-Thrashing Controls | Superseded by ADR-0008/0015 | Historical (Tier 3 routing & `author-guard` retired) |
| [ADR-0008](0008-tier0-cache-hygiene-and-role-late-binding.md) | Tier 0 Zero-Friction Isolation, Cache Hygiene & Role Late Binding | Accepted | Active (zero-tax Tier 0, role late binding, cache hygiene) |
| [ADR-0009](0009-tier3-boundary-hardening-and-roi-fidelity.md) | Tier 3 Boundary Hardening, ROI Fidelity & Acceptance Deduplication | Partially Superseded | Worker nested-spawn, busy-wait, 1+1 budget kept; Tier 3 gates retired |
| [ADR-0010](0010-deterministic-supervisor-oracle-fidelity-and-signal-calibration.md) | Deterministic Execution Supervisor, Oracle Fidelity & Signal Calibration | Partially Superseded | `code-context`, scratch tolerance, calibrated `risk-scan` kept; `executor`/`oracle-check` retired |
| [ADR-0011](0011-continuous-supervisor-cache-first-briefs-and-pretool-boundaries.md) | Continuous Supervisor, Cache-First Briefs, and PreTool Boundaries | Partially Superseded | `paseo-task-guard`, `tier2-ship`, 1-hop context kept; `executor` retired |
| [ADR-0012](0012-orthogonal-delivery-and-lightweight-concurrency.md) | Orthogonal Delivery Rigor, Diff-Radius Calibration & Lightweight Concurrency | Partially Superseded | `radar` & calibrated `risk-scan` kept; `fanout` & default mutation retired |
| [ADR-0013](0013-fast-feedback-living-specs-and-emergent-slices.md) | Fast Feedback Loops, Living Specs & Emergent Slice Delivery | Accepted | Active (`harness-config`, `slice-dispatch`, `bash-guard`, incremental verify, auto-archive) |
| [ADR-0014](0014-tier3-v2-fast-flow-architecture.md) | Tier 3 v2 Fast-Flow Architecture | Partially Superseded | Provider circuit breaker & ephemeral scratch kept; `v2` schema/`adversarial`/`executor` retired |
| [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md) | Single Micro-Slice Track, Pruning Discipline & Host Plugin Direction | Amended by ADR-0019 | Baseline pruning & plugin direction kept; default micro-slice-per-worktree amended by [ADR-0019](0019-direct-worktree-golden-path-and-lease-concurrency.md) |
| [ADR-0016](0016-tier2-progressive-sdd-ladder-and-plugin-closure.md) | Tier 2 Progressive SDD Ladder & Plugin Closure | Amended by ADR-0019 | Ladder, binding, R0 check & plugin closure kept; mandatory `slice/*` topology & hard sizing amended by [ADR-0019](0019-direct-worktree-golden-path-and-lease-concurrency.md) |
| [ADR-0017](0017-golden-path-hardening-async-review-and-pruning.md) | Golden-Path Hardening, Async Review & Pruning | Accepted | Active (single-pass drift sync, explicit-scope context, telemetry isolation, provider-prefix cooldown, stale-writer reconcile, handoff-safe `slice_land`, 1-hop `slice_review`, auto-cleanup, Bash-read deny pruning) |
| [ADR-0018](0018-sdd-separation-of-powers-and-immutable-red-oracle.md) | SDD Separation of Powers & Immutable `ceshi` Red Oracle | Amended by ADR-0019 | Active as **opt-in `--strict-tdd`** (default off on UI/UX Direct Worktree; `immutableTests` lock, `risk-scan`, `SCEN-*` closure & non-agent `HUMAN_ACCEPT` always active) |
| [ADR-0019](0019-direct-worktree-golden-path-and-lease-concurrency.md) | Direct-Worktree Golden Path, Living Amendments & File-Lease Concurrency | Amended by ADR-0020 | 5-step Golden Path, 4-way evolution, file-lease concurrency, opt-in `--strict-tdd`; ordering, watermarked review & watchdog recovery extended by [ADR-0020](0020-intent-scoped-golden-path-and-watermarked-review.md) |
| [ADR-0020](0020-intent-scoped-golden-path-and-watermarked-review.md) | Intent-Scoped Phase Delivery, Ordered Outer Gate & Watermarked Incremental Review | Amended by ADR-0021 | Active (intent-scoped local commits, `tasks.md`→`tier2-verify`→`slice_review` pre-gate, watermarked `incremental` review, watchdog review reconciliation, safe `Auto-continue`, no self-signed `PASS`) |
| [ADR-0021](0021-golden-path-scheduler-and-pruning.md) | Native Paseo Agent Scheduling Plane, Convergent Review Loop & Zero-Bloat Pruning | Accepted | Active (warm `anchasi` delta recheck, placeholder-free `Tier 2-Lite` briefs, incremental verify receipt cache, hard telemetry isolation, `scheduler.ts` quota×heterogeneity router & DAG backpressure queue, workspace archive hygiene, One-In-One-Out pruning) |

## 5-Question Fitness Gate (Before Any New Rule, Hook, or Script)

Every change to prompts, hooks, or pipeline scripts must answer:

1. **Single Source & One-In, One-Out:** Does it reuse shared modules without duplicating matchers/parsers, AND retire any superseded track/schema/rule in the same change?
2. **Enable Before Deny & Recur-Before-Hook:** Can the harness auto-heal or pre-warm deterministically? If adding a new deny hook, has the failure recurred `>=2` times in real sessions (first incident -> docs/craft only)?
3. **Safety Symmetry, Ceremony Asymmetry:** Do hard safety invariants (scope lock, no self-review, high-risk review) hold across tiers without leaking heavy ceremony onto Tier 0/1/light slices?
4. **30-Day Kill Criterion:** What real failure mode does it prevent, and will it be deleted if 30-day telemetry shows `<5%` adoption, `0` true positives, or `>20%` override rate?
5. **Runtime, Cache & Host Boundary:** Does it avoid permanent prompt tokens, synchronous large-file I/O, mid-turn cache invalidation, and single-CLI lock-in (cross-provider primitives belong in a thin Paseo Plugin, not duplicated CLI hooks)?

## Conventions

- Keep each ADR ≤ 70 lines, focused on **one** architectural decision.
- Never silently rewrite past decisions to erase history: mark superseded ADRs `Superseded by ADR-NNNN` and keep retired prose in `docs/history/`.
- Do not copy dynamic numeric thresholds or CLI flag lists into ADRs; link to the authoritative source instead.

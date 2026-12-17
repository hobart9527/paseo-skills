# Harness Architecture Decision Records (ADRs)

> **Authority boundary:** Live execution rules live exclusively in `~/.claude/CLAUDE.md` (global rules, Stop points, Tiers, Review scope/budget) and `skills/paseo-pipeline/SKILL.md` (Tier 3 orchestration). ADRs in this directory record **why** the harness is shaped this way, what alternatives were rejected, and how future iterations evolve. ADRs are **never** injected into runtime prompts (zero context-token tax).

## North-Star Architecture

**Enabling Harness Formula:**
`Single Source of Truth` + `Shared Execution Core` + `Progressive Unified Contract` + `Warm Environment & JIT Context` + `Self-Healing ACI & Self-Pruning Telemetry`.

```mermaid
flowchart TB
  subgraph L1["Layer 1: Single Source of Truth"]
    CLAUDE["~/.claude/CLAUDE.md + SKILL.md (runtime rules)"]
    ROLES["lib/roles.mjs + ~/.paseo/config.json (roles & profiles)"]
  end

  subgraph L2["Layer 2: Shared Execution Core"]
    CORE["lib/paths | lib/git | lib/paseo | lib/tasks | lib/spec-scan | lib/acceptance | lib/hook-core | lib/verify-policy | lib/verify-runner | lib/risk-scan"]
  end

  subgraph L3["Layer 3: Unified Facade & Enabling Hooks"]
    CLI["pipeline-run.mjs (single entry CLI + warm prepare-task + JIT brief)"]
    HOOKS["Lightweight hooks (O(1) tool-guard, Tier 1/2 risk & churn guardrails)"]
  end

  subgraph L4["Layer 4: Progressive Delivery (Tier 1 → 2 → 3)"]
    TIERS["Tier 1 (primary) ↔ Tier 2 (worktree + tier2-verify) ↔ Tier 3 (DAG + R0/FINAL)"]
  end

  L1 --> L2 --> L3 --> L4
```

## Decision Index

| ID | Title | Status | Target / Baseline |
|---|---|---|---|
| [ADR-0001](0001-single-source-and-shared-core.md) | Single Source of Truth, Shared Execution Core & Unified CLI Facade | Accepted | Landed (`lib/paths`, `lib/paseo`, `lib/git`, `lib/verify-policy`, `pipeline-run.mjs`) |
| [ADR-0002](0002-progressive-contract-and-recon-routing.md) | Recon-First Tier Routing & Progressive Unified OpenSpec Contract | Accepted | Landed (`aba7238` / `e373d11`; retired `TIER-PLAN` transcript parsing) |
| [ADR-0003](0003-bounded-sdd-review-and-oracle-fidelity.md) | Bounded SDD Review (1+1 Budget), Oracle Fidelity & Caveat Guard | Accepted | Landed (plus Tier 1 Stop risk sentinel & Tier 2/3 matrix sync) |
| [ADR-0004](0004-enabling-harness-environment-and-context.md) | Enabling Harness: Warm Worktrees, JIT Context & Self-Healing ACI | Accepted | Landed (worktree `--hydrate`/`--workspace-dir`, JIT `brief.mjs`, O(1) `tool-guard`) |
| [ADR-0005](0005-harness-telemetry-and-self-pruning.md) | Lightweight Local Telemetry & 30-Day Self-Pruning Governance | Accepted | Landed (`lib/telemetry.mjs`, `pipeline-run.mjs report`) |
| [ADR-0006](0006-contract-authoring-isolation-and-single-source.md) | Contract Authoring Isolation, Single-Source Verification & Unified Review | Accepted | Landed (`prepare-author`, `baseline-facts.md`, `tasks.md` `Verify/Entry`, unified `anchasi`) |
| [ADR-0007](0007-change-entropy-tier3-roi-and-anti-thrashing.md) | Change Entropy Budget, Tier 3 ROI Routing & Anti-Thrashing Controls | Accepted | Landed (partially superseded by [ADR-0008](0008-tier0-cache-hygiene-and-role-late-binding.md)) |
| [ADR-0008](0008-tier0-cache-hygiene-and-role-late-binding.md) | Tier 0 Zero-Friction Isolation, Cache Hygiene & Role Late Binding | Accepted | Landed (`tool-guard` role late binding, slim `profiles-check`, `tier-reminder` Tier 0 skip) |
| [ADR-0009](0009-tier3-boundary-hardening-and-roi-fidelity.md) | Tier 3 Boundary Hardening, ROI Fidelity & Acceptance Deduplication | Accepted | Landed (`tool-guard`, `tier-write`, `merge-task`, `freeze-check`, `acceptance-run`, `pipeline-run`) |
| [ADR-0010](0010-deterministic-supervisor-oracle-fidelity-and-signal-calibration.md) | Deterministic Execution Supervisor, Oracle Fidelity & Signal Calibration | Accepted | Landed (`lib/executor`, `lib/oracle-check`, `lib/code-context`, `freeze-check --light`, calibrated gates) |
| [ADR-0011](0011-continuous-supervisor-cache-first-briefs-and-pretool-boundaries.md) | Continuous Supervisor, Cache-First Briefs, and PreTool Boundaries | Accepted | Landed (`executor` flow/healer/`--auto-final`, 3-layer brief, `tier2-ship`, `paseo-task-guard`, fast oracle) |
| [ADR-0012](0012-orthogonal-delivery-and-lightweight-concurrency.md) | Orthogonal Delivery Rigor, Diff-Radius Calibration & Lightweight Concurrency | Accepted | Landed (diff-radius Tier 1, unlabeled `1+1` cap/failover, default Red-Proof, `radar`, Net-ROI `fanout`) |
| [ADR-0013](0013-fast-feedback-living-specs-and-emergent-slices.md) | Fast Feedback Loops, Living Specs & Emergent Slice Delivery | Accepted | Landed (`lib/harness-config`, `lib/slice-dispatch`, `lib/bash-guard`, `lib/review-budget`, narrow-only oracle, auto-archive, 130K reset) |
| [ADR-0014](0014-tier3-v2-fast-flow-architecture.md) | Tier 3 v2 Fast-Flow Architecture (Resilient Supervisor, Lean Contracts & Parallel Adversarial Verification) | Accepted | Implementing (`executor` activity wait + provider circuit breaker, single-source `worker-check`, `paseo-pipeline-v2`, parallel `adversarial`, anti-hub gate) |

## 5-Question Fitness Gate (Before Any New Rule, Hook, or Script)

Every change to prompts, hooks, or pipeline scripts must answer:

1. **Single Source:** Does it introduce a second rule copy, path matcher, role list, or parser instead of reusing a shared module?
2. **Enable Before Deny:** Can the harness auto-heal or pre-warm this deterministically instead of denying the agent and burning turns?
3. **Cross-Tier Symmetry:** Does the invariant hold consistently across Tier 1, Tier 2, and Tier 3 (no Tier 1/2 escape hatch)?
4. **Measurable & Prunable:** What real failure mode does it prevent, and how will we detect if it becomes dead weight (0 hits in 30 days or >20% false positives)?
5. **Runtime, Cache & Attention Cost:** Does it add permanent prompt tokens, synchronous large-file I/O, Tier 0 cognitive tax, or mid-turn `additionalContext` that invalidates Prompt Cache prefixes?

## Conventions

- Keep each ADR ≤ 70 lines, focused on **one** architectural decision.
- Never silently rewrite past decisions to erase history: mark superseded ADRs `Superseded by ADR-NNNN` and keep retired prose in `docs/history/`.
- Do not copy dynamic numeric thresholds or CLI flag lists into ADRs; link to the authoritative source instead.
